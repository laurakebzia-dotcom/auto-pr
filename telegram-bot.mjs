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
const AUTO_START_ENV = (process.env.AUTO_START_LOOP || 'false').toLowerCase() === 'true';
const NOTIFY_EACH_ENV = (process.env.NOTIFY_EACH_TASK || 'true').toLowerCase() !== 'false';
const BLOCK_MEDIA = (process.env.BLOCK_MEDIA || 'true').toLowerCase() !== 'false';
const HEADLESS = (process.env.HEADLESS || 'true').toLowerCase() !== 'false';
const WARMUP_ENABLED_ENV = (process.env.WARMUP_ENABLED || 'true').toLowerCase() !== 'false';
const WARMUP_EVERY_TASKS = Math.max(2, Number(process.env.WARMUP_EVERY_TASKS || 5));

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const FOLLOW_ONLY_ACTION = 'follow';
const MAX_CONSECUTIVE_ACTION_BLOCKED = 3;
const WITHDRAW_MIN_USD = 0.1;
const WITHDRAW_CONFIRM_TIMEOUT_MS = 5 * 60 * 1000;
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

function isXPlatform(platform) {
  return /^(x|twitter)$/i.test(String(platform || '').trim());
}

function isFollowTask(task) {
  return task && task.platform === 'instagram' && task.action === FOLLOW_ONLY_ACTION;
}

function isXFollowTask(task) {
  return task && isXPlatform(task.platform) && /^follow/i.test(String(task.action || '').trim());
}

function isXLikeTask(task) {
  return task && isXPlatform(task.platform) && /^like/i.test(String(task.action || '').trim());
}

function requiresScreenshotProof(task) {
  if (!task || typeof task !== 'object') return false;
  if (task.need_screenshot === true || task.requires_screenshot === true || task.screenshot_required === true) {
    return true;
  }
  return /^screenshot$/i.test(String(task.proof_type || task.check_type || '').trim());
}

function getTaskBucket(task) {
  if (isFollowTask(task)) return 'ig_follow';
  if (isXFollowTask(task)) return 'x_follow';
  if (isXLikeTask(task)) return 'x_like';
  return '';
}

function getTaskDisplayLabel(task) {
  const b = getTaskBucket(task);
  if (b === 'x_follow') return 'X Follow';
  if (b === 'x_like') return 'X Like';
  return 'IG Follow';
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
    xSocialAccount: null,
    igOk: false,
    igUsername: null,
    xOk: false,
    xUsername: null,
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
          const igAccounts = igPlat?.accounts || [];
          report.igSocialAccount = igAccounts.find((a) => a.is_active) || igAccounts[0] || null;
          const xPlat = platforms.find((p) => isXPlatform(p.platform));
          const xAccounts = xPlat?.accounts || [];
          report.xSocialAccount = xAccounts.find((a) => a.is_active) || xAccounts[0] || null;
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

  if (cookies.xHeader) {
    const hasAuthToken = /(?:^|;\s*)auth_token=[^;]+/.test(cookies.xHeader);
    const hasCt0 = /(?:^|;\s*)ct0=[^;]+/.test(cookies.xHeader);
    if (hasAuthToken && hasCt0) {
      report.xOk = true;
      const twidMatch = cookies.xHeader.match(/(?:^|;\s*)twid=[^;]*u(?:%3D|=)(\d+)/i);
      report.xUsername = report.xSocialAccount?.username
        ? String(report.xSocialAccount.username).replace(/^@+/, '')
        : twidMatch
        ? `id:${twidMatch[1]}`
        : 'X-User';
    } else {
      report.errors.push('Cookie X (Twitter) tidak lengkap (butuh auth_token & ct0).');
    }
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

function extractNestedBreak(payload, platformKeys) {
  const roots = [payload?.limits, payload?.breaks, payload?.cooldowns].filter((o) => o && typeof o === 'object');
  for (const root of roots) {
    for (const k of platformKeys) {
      const obj = root[k];
      if (obj && typeof obj === 'object' && obj.active !== false && obj.reached !== false) {
        const parsed = parseBreakInfo(obj);
        if (parsed.isBreak) return parsed;
      }
    }
  }
  return { isBreak: false, waitSec: 0, label: '' };
}

async function fetchPrTasksListByNet(prCookieHeader, netValue, maxPages = 6) {
  const allRows = [];
  let page = 1;
  let pages = 1;
  let ok = false;
  while (page <= pages && page <= maxPages) {
    const list = await prFetch(`/api/cabinet/tasks/list?sort=reward&p=${page}&net=${encodeURIComponent(netValue)}`, prCookieHeader);
    if (!list.ok || !list.data?.ok) break;
    ok = true;
    allRows.push(...(list.data.list?.rows || []));
    pages = Math.max(1, Number(list.data.list?.pages || 1));
    page += 1;
  }
  return { ok, rows: allRows };
}

async function fetchPrTasks(prCookieHeader, opts = {}) {
  const includeIg = opts.includeIg !== false;
  const includeX = Boolean(opts.includeX);
  const xMode = opts.xMode === 'follow' ? 'follow' : opts.xMode === 'off' ? 'off' : 'all';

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
  const igBreakInfo = extractNestedBreak(cab.data, ['instagram', 'ig']);
  const xBreakInfo = extractNestedBreak(cab.data, ['twitter', 'x']);

  const igTasks = [];
  if (includeIg) {
    const igRes = await fetchPrTasksListByNet(prCookieHeader, 'instagram', 10);
    const seen = new Map();
    for (const r of igRes.rows) {
      if (r && r.id != null && !seen.has(r.id)) seen.set(r.id, r);
    }
    igTasks.push(...Array.from(seen.values()).filter(isFollowTask));
  }

  const xFollowTasks = [];
  const xLikeTasks = [];
  if (includeX && xMode !== 'off') {
    let xRes = await fetchPrTasksListByNet(prCookieHeader, 'twitter', 8);
    if (!xRes.ok || xRes.rows.length === 0) {
      const xAlt = await fetchPrTasksListByNet(prCookieHeader, 'x', 8);
      if (xAlt.rows.length > 0) xRes = xAlt;
    }
    const seenX = new Map();
    for (const r of xRes.rows) {
      if (r && r.id != null && !seenX.has(r.id)) seenX.set(r.id, r);
    }
    for (const t of seenX.values()) {
      if (requiresScreenshotProof(t)) continue;
      if (isXFollowTask(t)) xFollowTasks.push(t);
      else if (xMode === 'all' && isXLikeTask(t)) xLikeTasks.push(t);
    }
  }

  return {
    active: cab.data.active || null,
    cooldownSec: cab.data.cooldown_sec || 5,
    today: cab.data.today || null,
    breakInfo: cabBreak,
    igBreakInfo,
    xBreakInfo,
    igTasks,
    xFollowTasks,
    xLikeTasks,
    tasks: [...igTasks, ...xFollowTasks, ...xLikeTasks],
  };
}

async function fetchFollowTasks(prCookieHeader) {
  const res = await fetchPrTasks(prCookieHeader, { includeIg: true, includeX: false });
  return {
    active: res.active,
    cooldownSec: res.cooldownSec,
    today: res.today,
    breakInfo: res.breakInfo.isBreak ? res.breakInfo : res.igBreakInfo,
    tasks: res.igTasks,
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
    (p) => (p.context && !p.dedicatedBrowser) || (p.surfContext && !p.surfDedicated) || p.withdrawInProgress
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
  const vbRaw = readTrimmedFile(p.vbFile);
  const igRaw = readTrimmedFile(p.igFile);
  const xRaw = p.xFile ? readTrimmedFile(p.xFile) : '';
  const proxyRaw = readTrimmedFile(p.proxyFile);
  const walletRaw = readTrimmedFile(p.walletFile);
  return {
    prRaw,
    vbRaw,
    igRaw,
    xRaw,
    proxyRaw,
    walletRaw,
    proxy: parseProxyUrl(proxyRaw),
    prHeader: prRaw ? parseCookieHeader(prRaw, ['pr.social']) : '',
    prList: prRaw
      ? parseCookieArray(prRaw, '.pr.social').filter(
          (c) => !c.domain || c.domain.toLowerCase().includes('pr.social')
        )
      : [],
    vbHeader: vbRaw ? parseCookieHeader(vbRaw, ['vboost.io', 'vboost.ru']) : '',
    vbList: vbRaw
      ? parseCookieArray(vbRaw, '.vboost.io').filter(
          (c) => !c.domain || c.domain.toLowerCase().includes('vboost')
        )
      : [],
    igHeader: igRaw ? parseCookieHeader(igRaw, ['instagram.com']) : '',
    igList: igRaw
      ? parseCookieArray(igRaw, '.instagram.com').filter(
          (c) => !c.domain || c.domain.toLowerCase().includes('instagram.com')
        )
      : [],
    xHeader: xRaw ? parseCookieHeader(xRaw, ['x.com', 'twitter.com']) : '',
    xList: xRaw
      ? parseCookieArray(xRaw, '.x.com').filter(
          (c) => !c.domain || /(?:^|\.)(x|twitter)\.com$/i.test(String(c.domain).trim())
        )
      : [],
  };
}

function getProfilePlatform(p) {
  return p?.state?.platform === 'vboost' ? 'vboost' : 'pr';
}

function getProfileXMode(p) {
  const m = p?.state?.xMode;
  if (m === 'off' || m === 'follow' || m === 'all') return m;
  return 'all';
}

function isProfileXEnabled(p, cookies) {
  return getProfilePlatform(p) === 'pr' && cookies.xList.length > 0 && getProfileXMode(p) !== 'off';
}

function getPlatformBadge(p) {
  if (getProfilePlatform(p) === 'vboost') return '[VB]';
  const hasX = p?.xFile && fs.existsSync(p.xFile) && getProfileXMode(p) !== 'off';
  const hasIg = p?.igFile && fs.existsSync(p.igFile);
  if (hasX && hasIg) return '[PR+X]';
  if (hasX) return '[X]';
  return '[PR]';
}

function isProfileCookieReady(p, cookies) {
  if (getProfilePlatform(p) === 'vboost') {
    return Boolean(cookies.vbList.length > 0 && cookies.igList.length > 0);
  }
  const hasIg = cookies.igList.length > 0;
  const hasX = isProfileXEnabled(p, cookies);
  return Boolean(cookies.prHeader && (hasIg || hasX));
}

// =============================================================================
// Multi-Profile Withdraw Helper (PR.Social USDT BEP20 with Telegram Confirm)
// =============================================================================

const pendingWithdraws = new Map();

function isValidBep20Address(addr) {
  return /^0x[a-fA-F0-9]{40}$/.test(String(addr || '').trim());
}

function floorTwoDecimals(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.floor((n + 1e-9) * 100) / 100;
}

function maskWallet(addr) {
  const s = String(addr || '').trim();
  if (!isValidBep20Address(s)) return 'Belum diset (ikut PR.Social)';
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

function parseConfirmModalInfo(bodyText) {
  const text = String(bodyText || '');
  const amountMatch = text.match(/Amount[ \t\r\n]+(\$?[\d.,]+)/i);
  const receiveMatch = text.match(/You receive[ \t\r\n]+([\d.,]+\s*USDT)/i);
  const networkMatch = text.match(/Network[ \t\r\n]+([^\n]+)/i);
  const feeMatch = text.match(/Fee[ \t\r\n]+(\$?[\d.,]+)/i);
  // Wallet address may wrap across two lines on mobile viewport (e.g. 0x... \n ...e4)
  const compactAddrMatch = text.match(/Your address[ \t\r\n]+([\s\S]{10,120}?)(?:\s+Fee\b|\s+Every request\b)/i);
  let address = '';
  if (compactAddrMatch) {
    const cleaned = compactAddrMatch[1].replace(/\s+/g, '');
    const exact = cleaned.match(/0x[a-fA-F0-9]{40}/);
    address = exact ? exact[0] : cleaned;
  } else {
    const fallbackAddr = text.replace(/\s+/g, '').match(/0x[a-fA-F0-9]{40}/);
    if (fallbackAddr) address = fallbackAddr[0];
  }
  return {
    amount: amountMatch ? amountMatch[1].trim() : '',
    receive: receiveMatch ? receiveMatch[1].trim() : '',
    network: networkMatch ? networkMatch[1].trim() : '',
    address,
    fee: feeMatch ? feeMatch[1].trim() : '',
  };
}

async function closePendingWithdraw(token) {
  const entry = pendingWithdraws.get(token);
  if (!entry) return;
  pendingWithdraws.delete(token);
  if (entry.timer) clearTimeout(entry.timer);
  const p = profiles.get(entry.profileName);
  if (p) p.withdrawInProgress = false;
  if (entry.context) {
    await entry.context.close().catch(() => {});
  }
  if (entry.dedicated) {
    await entry.dedicated.close().catch(() => {});
  }
}

async function closePendingWithdrawsForProfile(profileName) {
  for (const [token, entry] of Array.from(pendingWithdraws.entries())) {
    if (entry.profileName === profileName) {
      await closePendingWithdraw(token);
    }
  }
}

async function cleanupAllPendingWithdraws() {
  for (const token of Array.from(pendingWithdraws.keys())) {
    await closePendingWithdraw(token);
  }
}

async function prepareProfileWithdraw(p, customAmountRaw = null) {
  if (getProfilePlatform(p) === 'vboost') {
    await notify(
      `ℹ️ [${p.name}] Profil ini memakai platform VBoost.io.\nWithdraw otomatis 2-langkah saat ini khusus profil [PR]. Untuk VBoost, cek saldo di /check ${p.name} atau tarik langsung di vboost.io/cabinet.`
    );
    return;
  }
  if (p.withdrawInProgress) {
    await notify(`[${p.name}] Proses withdraw masih menunggu konfirmasi / sedang berjalan.`);
    return;
  }

  await closePendingWithdrawsForProfile(p.name);
  const cookies = loadProfileCookies(p);
  if (!cookies.prHeader || cookies.prList.length === 0) {
    await notify(`[${p.name}] Cookies PR.Social belum diisi. Jalankan /setpr ${p.name}`);
    return;
  }

  let parsedCustom = null;
  if (customAmountRaw != null && String(customAmountRaw).trim() !== '') {
    parsedCustom = Number(String(customAmountRaw).replace(',', '.').replace('$', ''));
    if (!Number.isFinite(parsedCustom) || parsedCustom < WITHDRAW_MIN_USD) {
      await notify(`[${p.name}] Nominal withdraw tidak valid. Minimal $${WITHDRAW_MIN_USD.toFixed(2)}.`);
      return;
    }
  }

  p.withdrawInProgress = true;
  let context = null;
  let dedicated = null;
  let keptPending = false;

  try {
    const check = await verifyLogins(cookies);
    if (!check.prOk) {
      await notify(`[${p.name}] Gagal cek PR.Social: ${check.errors.join(' | ') || 'Cookie expired'}`);
      return;
    }
    const rawBalance = Number(check.prBalance ?? 0);
    const maxAmount = floorTwoDecimals(rawBalance);
    if (!Number.isFinite(rawBalance) || maxAmount < WITHDRAW_MIN_USD) {
      await notify(
        `[${p.name}] Saldo belum cukup untuk withdraw.\nSaldo saat ini: $${rawBalance.toFixed(4)}\nMinimal withdraw: $${WITHDRAW_MIN_USD.toFixed(2)}`
      );
      return;
    }

    const targetAmount = parsedCustom != null ? floorTwoDecimals(parsedCustom) : maxAmount;
    if (targetAmount > maxAmount) {
      await notify(
        `[${p.name}] Nominal $${targetAmount.toFixed(2)} melebihi saldo bisa ditarik ($${maxAmount.toFixed(2)}).`
      );
      return;
    }

    await notify(`⏳ [${p.name}] Membuka pr.social/wallet untuk menyiapkan preview withdraw $${targetAmount.toFixed(2)}...`);

    let targetBrowser;
    if (cookies.proxy) {
      const executablePath = await ensureChromiumExecutable();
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

    context = await targetBrowser.newContext({
      userAgent: USER_AGENT,
      viewport: { width: 430, height: 900 },
      locale: 'en-US',
      timezoneId: 'Asia/Jakarta',
      deviceScaleFactor: 1,
      hasTouch: false,
      extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9,id;q=0.8' },
    });

    await context.addCookies(toPlaywrightCookies(cookies.prList, '.pr.social'));
    const page = await context.newPage();
    page.setDefaultTimeout(25000);

    await page.goto('https://pr.social/wallet', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(3500);

    const initialUrl = page.url().toLowerCase();
    const initialBody = await page.locator('body').innerText().catch(() => '');
    if (
      initialUrl.includes('/login') ||
      initialUrl.includes('/signin') ||
      (/sign in|log in/i.test(initialBody) && !/wallet|balance|withdraw/i.test(initialBody))
    ) {
      const shot = await captureSafeScreenshot(page);
      await sendPhoto(
        shot,
        `🚨 [${p.name}] Sesi PR.Social perlu login ulang untuk Withdraw. Kirim /setpr ${p.name}`
      );
      return;
    }

    const confirmBtnLocator = page.getByRole('button', { name: /confirm withdrawal/i }).first();
    let confirmVisible = await confirmBtnLocator.isVisible().catch(() => false);

    if (!confirmVisible) {
      // Fill wallet address only if input is empty and user saved a verified wallet via /setwallet
      if (isValidBep20Address(cookies.walletRaw)) {
        const addrInput = page
          .locator('input[placeholder*="0x" i], input[name*="address" i], input[id*="address" i]')
          .first();
        if (await addrInput.isVisible().catch(() => false)) {
          const curVal = String((await addrInput.inputValue().catch(() => '')) || '').trim();
          if (!curVal) {
            await addrInput.fill(cookies.walletRaw).catch(() => {});
            await sleep(400);
          }
        }
      }

      // Fill amount input (or press Max/All when withdrawing full balance)
      const amtInput = page
        .locator('input[type="number"], input[inputmode="decimal"], input[name*="amount" i], input[id*="amount" i]')
        .first();
      if (await amtInput.isVisible().catch(() => false)) {
        if (parsedCustom == null) {
          const maxBtn = page.getByRole('button', { name: /^(max|all|100%)$/i }).first();
          if (await maxBtn.isVisible().catch(() => false)) {
            await maxBtn.click({ timeout: 5000 }).catch(() => {});
            await sleep(500);
          }
          const afterMaxVal = String((await amtInput.inputValue().catch(() => '')) || '').trim();
          if (!afterMaxVal || Number(afterMaxVal) < WITHDRAW_MIN_USD) {
            await amtInput.fill(targetAmount.toFixed(2)).catch(() => {});
          }
        } else {
          await amtInput.fill(targetAmount.toFixed(2)).catch(() => {});
        }
        await sleep(500);
      }

      // Try clicking Withdraw / Continue / Next / Request withdrawal button to open Check & confirm modal
      const stepBtnCandidates = [
        page.getByRole('button', { name: /^withdraw$/i }).first(),
        page.getByRole('button', { name: /withdraw now|request withdrawal|continue|next|proceed/i }).first(),
      ];
      for (const btn of stepBtnCandidates) {
        if (await btn.isVisible().catch(() => false)) {
          const disabled = await btn.isDisabled().catch(() => false);
          if (!disabled) {
            await btn.click({ timeout: 8000 }).catch(() => {});
            await sleep(2500);
            confirmVisible = await confirmBtnLocator.isVisible().catch(() => false);
            if (confirmVisible) break;
          }
        }
      }

      // If still not visible (e.g. second step after clicking Withdraw on summary), try once more
      if (!confirmVisible) {
        const retryBtn = page
          .getByRole('button', { name: /withdraw|continue|next|review|confirm/i })
          .first();
        if (await retryBtn.isVisible().catch(() => false)) {
          const btnText = String((await retryBtn.innerText().catch(() => '')) || '').trim();
          if (!/confirm withdrawal/i.test(btnText)) {
            const disabled = await retryBtn.isDisabled().catch(() => false);
            if (!disabled) {
              await retryBtn.click({ timeout: 8000 }).catch(() => {});
              await sleep(2500);
            }
          }
        }
        confirmVisible = await confirmBtnLocator.isVisible().catch(() => false);
      }
    }

    const bodyText = await page.locator('body').innerText().catch(() => '');
    const modal = parseConfirmModalInfo(bodyText);
    const shot = await captureSafeScreenshot(page);

    if (!confirmVisible) {
      await sendPhoto(
        shot,
        [
          `⚠️ [${p.name}] Belum sampai layar "Confirm withdrawal" di pr.social/wallet.`,
          `Saldo terdeteksi: $${rawBalance.toFixed(4)}`,
          `Cek screenshot di atas (mungkin ada request pending 5 menit, alamat belum diset di web, atau perlu verifikasi).`,
          bodyText ? `\nCuplikan: ${bodyText.replace(/\s+/g, ' ').slice(0, 260)}` : '',
        ].join('\n')
      );
      return;
    }

    // Strict wallet mismatch protection when user configured /setwallet
    if (isValidBep20Address(cookies.walletRaw) && modal.address) {
      if (modal.address.toLowerCase() !== cookies.walletRaw.trim().toLowerCase()) {
        await sendPhoto(
          shot,
          [
            `🚨 [${p.name}] WITHDRAW DIBATALKAN OTOMATIS (ALAMAT BERBEDA!)`,
            `Di PR.Social: ${modal.address}`,
            `Target /setwallet: ${cookies.walletRaw.trim()}`,
            `Perbaiki alamat wallet dulu demi keamanan dana Anda.`,
          ].join('\n'),
          true
        );
        return;
      }
    }

    const token = crypto.randomBytes(4).toString('hex');
    const timer = setTimeout(() => {
      if (pendingWithdraws.has(token)) {
        void closePendingWithdraw(token);
        void notify(`⌛ [${p.name}] Preview withdraw kedaluwarsa (5 menit) dan dibatalkan otomatis.`);
      }
    }, WITHDRAW_CONFIRM_TIMEOUT_MS);

    pendingWithdraws.set(token, {
      token,
      profileName: p.name,
      page,
      context,
      dedicated,
      amountLabel: modal.amount || `$${targetAmount.toFixed(2)}`,
      receiveLabel: modal.receive || `${targetAmount.toFixed(2)} USDT`,
      networkLabel: modal.network || 'BNB Smart Chain (BEP20)',
      address: modal.address || cookies.walletRaw || '-',
      feeLabel: modal.fee || '$0.00',
      expectedWallet: isValidBep20Address(cookies.walletRaw) ? cookies.walletRaw.trim().toLowerCase() : '',
      timer,
    });
    keptPending = true;

    const caption = [
      `💸 [${p.name}] KONFIRMASI WITHDRAW`,
      `Amount: ${modal.amount || `$${targetAmount.toFixed(2)}`}`,
      `Receive: ${modal.receive || `${targetAmount.toFixed(2)} USDT`}`,
      `Network: ${modal.network || 'BNB Smart Chain (BEP20)'}`,
      `Address: ${modal.address || '(cek screenshot)'}`,
      `Fee: ${modal.fee || '$0.00'}`,
      ``,
      `Klik Konfirmasi dalam 5 menit untuk menekan "Confirm withdrawal".`,
    ].join('\n');

    await sendPhoto(shot, caption, false, {
      inline_keyboard: [
        [
          { text: '✅ Konfirmasi Withdraw', callback_data: `wdok:${token}` },
          { text: '❌ Batal', callback_data: `wdcancel:${token}` },
        ],
      ],
    });
    log(`Preview withdraw siap (saldo $${targetAmount.toFixed(2)}, token ${token}).`, p.name);
  } catch (err) {
    log(`Gagal menyiapkan withdraw: ${err.message}`, p.name);
    await notify(`⚠️ [${p.name}] Gagal membuka halaman withdraw: ${err.message}`);
  } finally {
    if (!keptPending) {
      p.withdrawInProgress = false;
      if (context) await context.close().catch(() => {});
      if (dedicated) await dedicated.close().catch(() => {});
    }
  }
}

async function confirmProfileWithdraw(token) {
  const entry = pendingWithdraws.get(token);
  if (!entry) {
    await notify('Konfirmasi withdraw sudah kedaluwarsa atau sudah diproses.');
    return;
  }
  const p = profiles.get(entry.profileName);
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;

  try {
    const page = entry.page;
    if (!page || page.isClosed()) {
      await notify(`[${entry.profileName}] Halaman withdraw sudah tertutup. Silakan ulangi /withdraw ${entry.profileName}.`);
      return;
    }

    const bodyBefore = await page.locator('body').innerText().catch(() => '');
    const modalBefore = parseConfirmModalInfo(bodyBefore);
    if (entry.expectedWallet && modalBefore.address && modalBefore.address.toLowerCase() !== entry.expectedWallet) {
      const shot = await captureSafeScreenshot(page);
      await sendPhoto(
        shot,
        `🚨 [${entry.profileName}] Dibatalkan sebelum klik: alamat di layar (${modalBefore.address}) tidak cocok dengan /setwallet!`
      );
      return;
    }

    const confirmBtn = page.getByRole('button', { name: /confirm withdrawal/i }).first();
    if (!(await confirmBtn.isVisible().catch(() => false))) {
      const shot = await captureSafeScreenshot(page);
      await sendPhoto(shot, `⚠️ [${entry.profileName}] Tombol "Confirm withdrawal" tidak ditemukan lagi di layar.`);
      return;
    }

    await confirmBtn.click({ timeout: 10000 });
    await sleep(4500);

    const bodyAfter = await page.locator('body').innerText().catch(() => '');
    const resultShot = await captureSafeScreenshot(page);
    const looksOk = /submitted|pending|held|requested|processing|success|in turn|5 min|withdrawal/i.test(bodyAfter);

    if (p) {
      p.state.stats.lastWithdrawAt = `${nowTimeStr()} (${entry.amountLabel})`;
      p.wdAlertBalance = 0;
      saveProfileState(p);
    }
    log(`Confirm withdrawal diklik (${entry.amountLabel} -> ${entry.address}).`, entry.profileName);

    await sendPhoto(
      resultShot,
      [
        looksOk
          ? `✅ [${entry.profileName}] REQUEST WITHDRAW TERKIRIM!`
          : `ℹ️ [${entry.profileName}] Tombol Confirm withdrawal sudah diklik — cek screenshot di atas:`,
        `Amount: ${entry.amountLabel} | Receive: ${entry.receiveLabel}`,
        `Network: ${entry.networkLabel}`,
        `Address: ${entry.address}`,
        `Catatan: PR.Social biasanya menahan request selama 5 menit sebelum diproses.`,
      ].join('\n'),
      true
    );
  } catch (err) {
    log(`Error konfirmasi withdraw: ${err.message}`, entry.profileName);
    await notify(`⚠️ [${entry.profileName}] Error saat konfirmasi withdraw: ${err.message}`);
  } finally {
    await closePendingWithdraw(token);
  }
}

async function cancelProfileWithdraw(token) {
  const entry = pendingWithdraws.get(token);
  if (!entry) {
    await notify('Request withdraw sudah tidak aktif.');
    return;
  }
  const name = entry.profileName;
  await closePendingWithdraw(token);
  await notify(`❌ [${name}] Withdraw dibatalkan.`);
}

async function checkAutoWithdrawAlert(p, cookies) {
  const target = Number(p.state.autoWithdrawMin || 0);
  if (!Number.isFinite(target) || target < WITHDRAW_MIN_USD) return;
  if (p.withdrawInProgress) return;
  const now = Date.now();
  if (now - (p.lastWdCheckAt || 0) < 10 * 60 * 1000) return;
  p.lastWdCheckAt = now;
  try {
    const me = await prFetch('/api/auth/me', cookies.prHeader);
    const bal = Number(me.data?.user?.balance ?? me.data?.user?.wallet_balance ?? me.data?.user?.money ?? 0);
    if (bal < target) {
      p.wdAlertBalance = 0;
      return;
    }
    if (p.wdAlertBalance && bal < p.wdAlertBalance + target * 0.5) return;
    p.wdAlertBalance = bal;
    await notify(
      `💰 [${p.name}] Saldo sudah mencapai $${bal.toFixed(4)} (target ≥ $${target.toFixed(2)})!\nTekan tombol di bawah untuk preview & konfirmasi Withdraw.`,
      false,
      {
        inline_keyboard: [[{ text: `💸 Withdraw ${p.name}`, callback_data: `pwd:${p.name}` }]],
      }
    );
  } catch {
    // ignore transient balance check failure
  }
}

// =============================================================================
// Per-Profile PR.Social Web Surfing Helper (https://pr.social/tools)
// =============================================================================

const PR_TOOLS_URL = 'https://pr.social/tools';
const SURF_MAX_POPUP_TABS = 3;

function extractSurfInfo(bodyText) {
  const text = String(bodyText || '');
  const codeMatch =
    text.match(/(?:code|kode|connect|extension)[^0-9]{0,25}(\d{4}[-\s]?\d{4})/i) ||
    text.match(/\b(\d{8})\b/);
  const mentionsExtension = /chrome extension|pr surf|extension|apk|android app/i.test(text);
  const mentionsSurfing = /surf|surfing|traffic|auto[- ]?visit/i.test(text);
  return {
    code: codeMatch ? codeMatch[1].replace(/[-\s]/g, '') : '',
    mentionsExtension,
    mentionsSurfing,
  };
}

async function stopProfileSurfing(p, silent = false) {
  p.surfActive = false;
  if (p.surfTimer) {
    clearInterval(p.surfTimer);
    p.surfTimer = null;
  }
  const ctx = p.surfContext;
  const ded = p.surfDedicated;
  p.surfContext = null;
  p.surfPage = null;
  p.surfDedicated = null;
  p.surfStartedAt = 0;
  p.surfStatus = 'OFF';
  if (ctx) await ctx.close().catch(() => {});
  if (ded) await ded.close().catch(() => {});
  await maybeCloseSharedBrowser();
  if (!silent) {
    log('Web Surfing PR.Social dihentikan.', p.name);
  }
}

async function stopAllSurfing() {
  for (const p of profiles.values()) {
    if (p.surfActive || p.surfContext || p.surfDedicated) {
      await stopProfileSurfing(p, true);
    }
  }
}

async function startProfileSurfing(p) {
  if (getProfilePlatform(p) === 'vboost') {
    await notify(`ℹ️ [${p.name}] Profil ini memakai VBoost.io. Web Surfing pr.social/tools khusus profil [PR].`);
    return;
  }
  if (p.surfActive && p.surfPage && !p.surfPage.isClosed()) {
    await notify(`[${p.name}] Web Surfing sudah aktif di ${PR_TOOLS_URL}. Gunakan /surfshot ${p.name} untuk cek layar.`);
    return;
  }

  await stopProfileSurfing(p, true);

  const cookies = loadProfileCookies(p);
  if (!cookies.prHeader || cookies.prList.length === 0) {
    await notify(`[${p.name}] Cookies PR.Social belum diisi. Jalankan /setpr ${p.name}`);
    return;
  }

  p.surfActive = true;
  p.surfStatus = 'Membuka...';
  p.surfTabsVisited = 0;
  p.surfCode = '';
  p.surfStartedAt = Date.now();

  try {
    let targetBrowser;
    if (cookies.proxy) {
      const executablePath = await ensureChromiumExecutable();
      p.surfDedicated = await chromium.launch({
        executablePath,
        headless: HEADLESS,
        args: LAUNCH_ARGS,
        proxy: cookies.proxy,
      });
      targetBrowser = p.surfDedicated;
    } else {
      targetBrowser = await getSharedBrowser();
    }

    const context = await targetBrowser.newContext({
      userAgent: USER_AGENT,
      viewport: { width: 1280, height: 820 },
      locale: 'en-US',
      timezoneId: 'Asia/Jakarta',
      deviceScaleFactor: 1,
      hasTouch: false,
      extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9,id;q=0.8' },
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

    await context.addCookies(toPlaywrightCookies(cookies.prList, '.pr.social'));

    // Monitor any popup/surf tabs opened by PR.Social and cap count to keep RAM low
    context.on('page', async (newPage) => {
      if (!p.surfActive || isShuttingDown) {
        await newPage.close().catch(() => {});
        return;
      }
      if (newPage === p.surfPage) return;
      p.surfTabsVisited += 1;
      try {
        await newPage.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        await sleep(randomBetween(2000, 4000));
        await newPage.mouse.wheel(0, randomBetween(120, 320)).catch(() => {});
        const openPages = context.pages().filter((pg) => pg !== p.surfPage && !pg.isClosed());
        if (openPages.length > SURF_MAX_POPUP_TABS) {
          for (const oldPg of openPages.slice(0, openPages.length - SURF_MAX_POPUP_TABS)) {
            await oldPg.close().catch(() => {});
          }
        }
      } catch {
        // ignore closed tab errors
      }
    });

    const page = await context.newPage();
    page.setDefaultTimeout(25000);
    p.surfContext = context;
    p.surfPage = page;

    await page.goto(PR_TOOLS_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(3500);

    const urlLower = page.url().toLowerCase();
    const bodyText = await page.locator('body').innerText().catch(() => '');
    if (
      urlLower.includes('/login') ||
      urlLower.includes('/signin') ||
      (/sign in|log in/i.test(bodyText) && !/tools|surf|dashboard|balance/i.test(bodyText))
    ) {
      const shot = await captureSafeScreenshot(page);
      await stopProfileSurfing(p, true);
      await sendPhoto(
        shot,
        `🚨 [${p.name}] Sesi PR.Social perlu login ulang untuk Surfing. Kirim /setpr ${p.name}`
      );
      return;
    }

    // Try opening Surfing section / clicking Start button if shown directly on /tools
    const clickCandidates = [
      page.getByRole('button', { name: /start surfing|start surf|open surfing/i }).first(),
      page.getByRole('link', { name: /surfing|pr surf/i }).first(),
      page.getByRole('button', { name: /^surfing$/i }).first(),
    ];
    for (const loc of clickCandidates) {
      if (await loc.isVisible().catch(() => false)) {
        const disabled = await loc.isDisabled().catch(() => false);
        if (!disabled) {
          await loc.click({ timeout: 8000 }).catch(() => {});
          await sleep(2500);
          break;
        }
      }
    }

    // Secondary attempt for Start button after entering Surfing tab
    const startBtn = page.getByRole('button', { name: /^(start|start surfing|begin)$/i }).first();
    if (await startBtn.isVisible().catch(() => false)) {
      const disabled = await startBtn.isDisabled().catch(() => false);
      if (!disabled) {
        await startBtn.click({ timeout: 8000 }).catch(() => {});
        await sleep(2000);
      }
    }

    const afterText = await page.locator('body').innerText().catch(() => '');
    const surfInfo = extractSurfInfo(afterText);
    p.surfCode = surfInfo.code || '';
    p.surfStatus = surfInfo.code ? `Kode: ${surfInfo.code}` : 'Aktif';

    const shot = await captureSafeScreenshot(page);
    const lines = [
      `🌐 [${p.name}] WEB SURFING AKTIF (${PR_TOOLS_URL})`,
      surfInfo.code ? `Kode PR Surf terdeteksi: ${surfInfo.code}` : `Status: Tab surfing dijaga aktif 24/7`,
    ];
    if (surfInfo.mentionsExtension && surfInfo.code) {
      lines.push(
        `Catatan: Jika pr.social/tools memakai ekstensi resmi PR Surf Chrome / aplikasi Android, gunakan kode ${surfInfo.code} di atas.`
      );
    }
    lines.push(`Pantau layar kapan saja lewat tombol Screenshot atau /surfshot ${p.name}.`);

    await sendPhoto(shot, lines.join('\n'), false, {
      inline_keyboard: [
        [
          { text: '📸 Screenshot Surf', callback_data: `surfshot:${p.name}` },
          { text: '⏹ Stop Surf', callback_data: `surfstop:${p.name}` },
        ],
        [{ text: '🌐 Menu Surfing', callback_data: 'cmd:surfmenu' }],
      ],
    });
    log(`Web Surfing dimulai (${PR_TOOLS_URL}${surfInfo.code ? `, kode ${surfInfo.code}` : ''}).`, p.name);

    // Lightweight keep-alive & auto-advance loop every 35s
    p.surfTimer = setInterval(async () => {
      if (!p.surfActive || isShuttingDown) return;
      if (!p.surfPage || p.surfPage.isClosed()) {
        await stopProfileSurfing(p, true);
        await notify(`⚠️ [${p.name}] Tab Web Surfing tertutup, mode surfing dihentikan.`);
        return;
      }
      try {
        const curUrl = p.surfPage.url().toLowerCase();
        if (curUrl.includes('/login') || curUrl.includes('/signin')) {
          const errShot = await captureSafeScreenshot(p.surfPage);
          await stopProfileSurfing(p, true);
          await sendPhoto(errShot, `🚨 [${p.name}] Web Surfing berhenti karena sesi PR.Social logout.`);
          return;
        }
        // Subtle keep-alive movement so session stays active
        await p.surfPage.mouse.wheel(0, randomBetween(40, 120)).catch(() => {});
        await sleep(500);
        await p.surfPage.mouse.wheel(0, -randomBetween(40, 120)).catch(() => {});

        // Click Next/Continue/Start button if PR.Social pauses for next site
        const nextBtn = p.surfPage
          .getByRole('button', { name: /^(start surfing|continue|next site|next|resume)$/i })
          .first();
        if (await nextBtn.isVisible().catch(() => false)) {
          const disabled = await nextBtn.isDisabled().catch(() => false);
          if (!disabled) {
            await nextBtn.click({ timeout: 5000 }).catch(() => {});
          }
        }
      } catch {
        // ignore transient keep-alive error
      }
    }, 35000);
  } catch (err) {
    log(`Gagal memulai Web Surfing: ${err.message}`, p.name);
    await stopProfileSurfing(p, true);
    await notify(`⚠️ [${p.name}] Gagal membuka Web Surfing (${PR_TOOLS_URL}): ${err.message}`);
  }
}

async function getOrCreateProfilePage(p, cookies) {
  const signature = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        c: cookies.igList.map((c) => `${c.name}=${c.value}`),
        x: (cookies.xList || []).map((c) => `${c.name}=${c.value}`),
        px: cookies.proxyRaw,
      })
    )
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

  if (cookies.igList.length > 0) {
    await context.addCookies(toPlaywrightCookies(cookies.igList, '.instagram.com'));
  }
  if (cookies.xList && cookies.xList.length > 0) {
    await context.addCookies(buildXPlaywrightCookies(cookies.xList));
  }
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

function isNavTimeoutError(err) {
  const msg = String(err?.message || err || '');
  return /timeout.*exceeded|net::err_timed_out|net::err_connection_timed_out|net::err_connection_reset|net::err_aborted/i.test(msg);
}

function extractIgUsernameSlug(targetUrl) {
  try {
    const u = new URL(targetUrl);
    const parts = u.pathname.split('/').filter(Boolean);
    return (parts[0] || '').toLowerCase();
  } catch {
    return '';
  }
}

async function isExpectedIgPageReady(page, expectedSlug) {
  const curUrl = (page.url() || '').toLowerCase();
  if (!curUrl.includes('instagram.com')) return false;
  if (/\/accounts\/login|\/challenge|\/accounts\/suspended/i.test(curUrl)) return true;
  if (expectedSlug && !curUrl.includes(`/${expectedSlug}`)) return false;
  return await page
    .locator('header, main, input[name="username"], input[name="password"]')
    .first()
    .isVisible()
    .catch(() => false);
}

async function gotoInstagramWithRetry(p, page, targetUrl) {
  const expectedSlug = extractIgUsernameSlug(targetUrl);
  const attempts = [
    { waitUntil: 'domcontentloaded', timeout: 45000, label: 'domcontentloaded' },
    { waitUntil: 'commit', timeout: 45000, label: 'commit (retry)' },
  ];

  let lastErr = null;
  for (let i = 0; i < attempts.length; i++) {
    const opt = attempts[i];
    try {
      await page.goto(targetUrl, { waitUntil: opt.waitUntil, timeout: opt.timeout });
      if (opt.waitUntil === 'commit') {
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        await page
          .locator('header, main, input[name="username"], input[name="password"]')
          .first()
          .waitFor({ state: 'visible', timeout: 20000 })
          .catch(() => {});
        const ready = await isExpectedIgPageReady(page, expectedSlug);
        if (!ready) {
          throw new Error(`Halaman Instagram tidak kunjung selesai dimuat (${targetUrl}).`);
        }
      }
      p.consecutiveNavTimeouts = 0;
      return;
    } catch (err) {
      lastErr = err;
      if (!isNavTimeoutError(err) && i === 0) throw err;

      // If the expected Instagram page already rendered even though domcontentloaded stalled, continue
      if (await isExpectedIgPageReady(page, expectedSlug)) {
        await page.evaluate(() => window.stop()).catch(() => {});
        p.consecutiveNavTimeouts = 0;
        log(`Halaman sudah termuat meski ${opt.label} timeout, lanjut...`, p.name);
        return;
      }

      if (i === 0) {
        log(`Timeout membuka ${targetUrl} (${opt.label}), mencoba ulang dengan mode ringan...`, p.name);
        await page.evaluate(() => window.stop()).catch(() => {});
        await sleep(randomBetween(2000, 3200));
      }
    }
  }

  p.consecutiveNavTimeouts = (p.consecutiveNavTimeouts || 0) + 1;
  const timeoutErr = new Error(
    `Timeout membuka Instagram (${targetUrl}) setelah ${attempts.length} percobaan. Koneksi lambat/proxy tersendat.`
  );
  timeoutErr.code = 'IG_NAV_TIMEOUT';
  timeoutErr.cause = lastErr;
  throw timeoutErr;
}

const FOLLOW_BTN_TEXT_RE = /^\s*(Follow|Follow Back|Following|Requested|Ikuti|Ikuti Balik|Mengikuti|Diminta)\s*$/i;
const IG_NON_PROFILE_PATH_RE = /^\/(p|reel|reels|tv|stories|explore|direct|accounts)\b/i;

function isNonProfileIgUrl(url) {
  try {
    const u = new URL(url);
    return IG_NON_PROFILE_PATH_RE.test(u.pathname || '');
  } catch {
    return false;
  }
}

async function findFollowButtonLocator(page, timeoutMs = 18000) {
  const headerLoc = page
    .locator('header button, header [role="button"], button._aswp')
    .filter({ hasText: FOLLOW_BTN_TEXT_RE })
    .first();
  const fallbackLoc = page
    .locator('main button, main [role="button"]')
    .filter({ hasText: FOLLOW_BTN_TEXT_RE })
    .first();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await headerLoc.isVisible().catch(() => false)) {
      return headerLoc;
    }
    if (await fallbackLoc.isVisible().catch(() => false)) {
      return fallbackLoc;
    }
    await sleep(600);
  }
  const err = new Error(
    `Tombol Follow tidak ditemukan di ${page.url() || 'halaman IG'} (timeout ${Math.round(timeoutMs / 1000)}d).`
  );
  err.code = 'IG_FOLLOW_BTN_NOT_FOUND';
  throw err;
}

async function executeFollowAction(p, page, order) {
  const targetUrl = normalizeIgTargetUrl(order.target_url, order.target);
  if (!targetUrl) throw new Error('URL target Instagram kosong.');
  if (order.action !== FOLLOW_ONLY_ACTION) {
    throw new Error(`Hanya tugas Follow yang didukung (ditemukan: ${order.action}).`);
  }
  if (isNonProfileIgUrl(targetUrl)) {
    const err = new Error(`URL target bukan halaman profil Instagram: ${targetUrl}`);
    err.code = 'IG_NOT_PROFILE_URL';
    throw err;
  }

  log(`Membuka ${targetUrl}`, p.name);
  await gotoInstagramWithRetry(p, page, targetUrl);
  await sleep(randomBetween(3000, 4800));
  await page.mouse.wheel(0, randomBetween(80, 220)).catch(() => {});
  await sleep(randomBetween(600, 1200));

  const sec = await detectInstagramSecurityState(page);
  if (sec.blocked) {
    const err = new Error(sec.reason);
    err.code = sec.code;
    throw err;
  }

  if (isNonProfileIgUrl(page.url())) {
    const err = new Error(`URL Instagram mengarah ke non-profil (${page.url()}), bukan tugas Follow profil.`);
    err.code = 'IG_NOT_PROFILE_URL';
    throw err;
  }

  const bodyText = await page.locator('body').innerText().catch(() => '');
  if (/sorry, this page isn'?t available|profile isn'?t available|link you followed may be broken|account has been suspended|halaman ini tidak tersedia|akun ini ditangguhkan/i.test(bodyText)) {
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

  const followBtn = await findFollowButtonLocator(page, 18000);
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
          Array.from(document.querySelectorAll('header button, header [role="button"], main button, main [role="button"], button._aswp'))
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
// X (Twitter) Actions & Safety Detection (PR.Social Auto-Check)
// =============================================================================

function normalizeXTargetUrl(targetUrl, target, action = 'follow') {
  const raw = String(targetUrl || '').trim();
  if (raw) {
    const withProto = raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw.replace(/^\/+/, '')}`;
    return withProto.replace(/^https?:\/\/(?:www\.|mobile\.)?twitter\.com\b/i, 'https://x.com');
  }
  const cleanHandle = String(target || '').trim().replace(/^@+/, '');
  if (!cleanHandle) return '';
  if (/^https?:\/\//i.test(cleanHandle)) {
    return cleanHandle.replace(/^https?:\/\/(?:www\.|mobile\.)?twitter\.com\b/i, 'https://x.com');
  }
  return /^follow/i.test(action) ? `https://x.com/${cleanHandle}` : '';
}

function buildXPlaywrightCookies(xList) {
  const base = toPlaywrightCookies(xList, '.x.com');
  const mirrored = [];
  for (const c of base) {
    const dom = String(c.domain || '.x.com').toLowerCase();
    if (/^(auth_token|ct0|twid)$/i.test(c.name)) {
      if (dom.includes('twitter.com')) {
        mirrored.push({ ...c, domain: '.x.com' });
      } else if (dom.includes('x.com')) {
        mirrored.push({ ...c, domain: '.twitter.com' });
      }
    }
  }
  return [...base, ...mirrored];
}

function extractXStatusId(url) {
  const m = String(url || '').match(/\/status\/(\d+)/i);
  return m ? m[1] : '';
}

async function detectXSecurityState(page) {
  const url = (page.url() || '').toLowerCase();
  if (/\/i\/flow\/login|\/login\b/.test(url)) {
    return { blocked: true, code: 'X_LOGIN_REQUIRED', reason: 'Sesi cookies X (Twitter) kedaluwarsa (halaman login).' };
  }
  if (/\/account\/suspended/.test(url)) {
    return { blocked: true, code: 'X_SUSPENDED', reason: 'Akun X (Twitter) ditangguhkan (suspended).' };
  }
  if (/\/account\/access/.test(url)) {
    return { blocked: true, code: 'X_CHALLENGE_REQUIRED', reason: 'X (Twitter) meminta verifikasi / unlock akun.' };
  }
  const bodyText = await page.locator('body').innerText().catch(() => '');
  if (/your account is suspended|account suspended|akun anda ditangguhkan/i.test(bodyText)) {
    return { blocked: true, code: 'X_SUSPENDED', reason: 'Akun X (Twitter) ditangguhkan.' };
  }
  if (/unable to follow more people at this time|you are unable to follow|rate limit exceeded/i.test(bodyText)) {
    return { blocked: true, code: 'X_ACTION_BLOCKED', reason: 'X (Twitter) membatasi follow/like sementara (rate limit).' };
  }
  const hasLoginForm = await page.locator('input[autocomplete="username"], a[href="/login"]').count().catch(() => 0);
  if (hasLoginForm > 0 && /sign in to x|log in to x|masuk ke x/i.test(bodyText)) {
    return { blocked: true, code: 'X_LOGIN_REQUIRED', reason: 'Form login X (Twitter) muncul. Perbarui /setx.' };
  }
  return { blocked: false, code: '', reason: '' };
}

async function gotoXWithRetry(p, page, targetUrl) {
  const attempts = [
    { waitUntil: 'domcontentloaded', timeout: 45000, label: 'domcontentloaded' },
    { waitUntil: 'commit', timeout: 45000, label: 'commit (retry)' },
  ];
  let lastErr = null;
  for (let i = 0; i < attempts.length; i++) {
    const opt = attempts[i];
    try {
      await page.goto(targetUrl, { waitUntil: opt.waitUntil, timeout: opt.timeout });
      if (opt.waitUntil === 'commit') {
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        await page.locator('[data-testid="primaryColumn"], main').first().waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
      }
      return;
    } catch (err) {
      lastErr = err;
      if (!isNavTimeoutError(err) && i === 0) throw err;
      const curUrl = (page.url() || '').toLowerCase();
      const hasMain = await page.locator('[data-testid="primaryColumn"], main').first().isVisible().catch(() => false);
      if ((curUrl.includes('x.com') || curUrl.includes('twitter.com')) && hasMain) {
        await page.evaluate(() => window.stop()).catch(() => {});
        log(`Halaman X sudah termuat meski ${opt.label} timeout, lanjut...`, p.name);
        return;
      }
      if (i === 0) {
        log(`Timeout membuka ${targetUrl} (${opt.label}), mencoba ulang...`, p.name);
        await page.evaluate(() => window.stop()).catch(() => {});
        await sleep(randomBetween(2000, 3200));
      }
    }
  }
  const timeoutErr = new Error(`Timeout membuka X (${targetUrl}) setelah ${attempts.length} percobaan.`);
  timeoutErr.code = 'X_NAV_TIMEOUT';
  timeoutErr.cause = lastErr;
  throw timeoutErr;
}

const X_FOLLOW_BTN_TEXT_RE = /^\s*(Follow|Follow back|Ikuti|Ikuti balik)\s*$/i;
const X_FOLLOWING_BTN_TEXT_RE = /^\s*(Following|Pending|Requested|Mengikuti|Menunggu)\s*$/i;

async function isInsideExcludedXZone(locator) {
  return await locator
    .evaluate((el) =>
      Boolean(
        el.closest('nav, aside, [data-testid="sidebarColumn"], article[data-testid="tweet"], [role="tablist"]')
      )
    )
    .catch(() => true);
}

async function findVisibleXProfileBtn(scope, selectors, textRe) {
  for (const sel of selectors) {
    const base = scope.locator(sel);
    const group = textRe ? base.filter({ hasText: textRe }) : base;
    const count = Math.min(await group.count().catch(() => 0), 20);
    for (let i = 0; i < count; i++) {
      const loc = group.nth(i);
      if (!(await loc.isVisible().catch(() => false))) continue;
      if (await isInsideExcludedXZone(loc)) continue;
      if (textRe) {
        const txt = (await loc.innerText().catch(() => '')).trim();
        if (!textRe.test(txt)) continue;
      }
      return loc;
    }
  }
  return null;
}

async function findXFollowButton(scope) {
  // 1. Classic X testid / aria-label selectors
  const exact = await findVisibleXProfileBtn(
    scope,
    [
      '[data-testid="placementTracking"] [data-testid$="-follow"]',
      'button[data-testid$="-follow"], [role="button"][data-testid$="-follow"]',
      'button[aria-label^="Follow @"], [role="button"][aria-label^="Follow @"]',
    ],
    null
  );
  if (exact) return exact;

  // 2. New 2026 X profile layout ("Message" | "Follow" pill button inside primaryColumn)
  return await findVisibleXProfileBtn(scope, ['button, [role="button"]'], X_FOLLOW_BTN_TEXT_RE);
}

async function findXFollowingButton(scope) {
  const exact = await findVisibleXProfileBtn(
    scope,
    [
      '[data-testid="placementTracking"] [data-testid$="-unfollow"], [data-testid="placementTracking"] [data-testid$="-pending"]',
      'button[data-testid$="-unfollow"], button[data-testid$="-pending"], [role="button"][data-testid$="-unfollow"], [role="button"][data-testid$="-pending"]',
      'button[aria-label^="Following @"], button[aria-label^="Pending @"], [role="button"][aria-label^="Following @"]',
    ],
    null
  );
  if (exact) return exact;

  // Text fallback strictly excludes follower counts like "1,692 Following"
  return await findVisibleXProfileBtn(scope, ['button, [role="button"]'], X_FOLLOWING_BTN_TEXT_RE);
}

async function executeXFollowAction(p, page, order) {
  const targetUrl = normalizeXTargetUrl(order.target_url, order.target, 'follow');
  if (!targetUrl) throw new Error('URL target profil X (Twitter) kosong.');

  log(`[X] Membuka ${targetUrl}`, p.name);
  await gotoXWithRetry(p, page, targetUrl);
  await sleep(randomBetween(2800, 4400));

  const sec = await detectXSecurityState(page);
  if (sec.blocked) {
    const err = new Error(sec.reason);
    err.code = sec.code;
    throw err;
  }

  const primaryCol = page.locator('[data-testid="primaryColumn"]').first();
  await primaryCol.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
  const scope = (await primaryCol.isVisible().catch(() => false)) ? primaryCol : page.locator('main').first();

  const bodyText = await page.locator('body').innerText().catch(() => '');
  if (/this account doesn'?t exist|account suspended|try searching for another/i.test(bodyText)) {
    const err = new Error('Profil target X tidak tersedia / ditangguhkan.');
    err.code = 'X_TARGET_UNAVAILABLE';
    throw err;
  }

  if (await findXFollowingButton(scope)) {
    log('[X] Sudah mengikuti / pending.', p.name);
    return;
  }

  let followBtn = null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !followBtn) {
    if (await findXFollowingButton(scope)) {
      log('[X] Sudah mengikuti / pending.', p.name);
      return;
    }
    followBtn = await findXFollowButton(scope);
    if (!followBtn) await sleep(600);
  }

  if (!followBtn) {
    const err = new Error(`Tombol Follow X tidak ditemukan di ${page.url()}`);
    err.code = 'X_FOLLOW_BTN_NOT_FOUND';
    throw err;
  }

  await humanMoveAndClick(page, followBtn);

  let settled = false;
  for (let i = 0; i < 10; i++) {
    await sleep(1000);
    const postSec = await detectXSecurityState(page);
    if (postSec.blocked) {
      const err = new Error(postSec.reason);
      err.code = postSec.code;
      throw err;
    }
    if (await findXFollowingButton(scope)) {
      settled = true;
      break;
    }
  }

  if (!settled) {
    const err = new Error('Klik Follow X belum berubah ke Following/Pending.');
    err.code = 'X_FOLLOW_NOT_APPLIED';
    throw err;
  }
  log('[X] Follow sukses dikonfirmasi di UI X!', p.name);
}

async function isInsideXNavOrSidebar(locator) {
  return await locator
    .evaluate((el) => Boolean(el.closest('nav, aside, [data-testid="sidebarColumn"]')))
    .catch(() => true);
}

async function findFirstVisibleXBtn(scope, selectors, filterFn = null) {
  for (const sel of selectors) {
    const group = scope.locator(sel);
    const count = Math.min(await group.count().catch(() => 0), 12);
    for (let i = 0; i < count; i++) {
      const loc = group.nth(i);
      if (!(await loc.isVisible().catch(() => false))) continue;
      if (await isInsideXNavOrSidebar(loc)) continue;
      if (filterFn) {
        const ok = await filterFn(loc).catch(() => false);
        if (!ok) continue;
      }
      return loc;
    }
  }
  return null;
}

async function findXUnlikeButton(scope) {
  return await findFirstVisibleXBtn(scope, [
    '[data-testid="unlike"]',
    'button[aria-label*="Unlike" i], [role="button"][aria-label*="Unlike" i]',
    'button[aria-label*="Liked" i], [role="button"][aria-label*="Liked" i]',
    'button[aria-label*="Batal suka" i], [role="button"][aria-label*="Batal suka" i]',
    'button[aria-label*="Disukai" i], [role="button"][aria-label*="Disukai" i]',
    'button[aria-pressed="true"][aria-label*="Like" i], button[aria-pressed="true"][aria-label*="Suka" i]',
  ]);
}

async function findXLikeButton(scope) {
  // 1. Classic X testid
  const classic = await findFirstVisibleXBtn(scope, ['[data-testid="like"]']);
  if (classic) return classic;

  // 2. New 2026 X aria-label selectors (e.g. "240 Likes. Like", "Like", "Suka")
  const byAria = await findFirstVisibleXBtn(
    scope,
    ['button[aria-label*="Like" i], [role="button"][aria-label*="Like" i], button[aria-label*="Suka" i], [role="button"][aria-label*="Suka" i]'],
    async (loc) => {
      const al = (await loc.getAttribute('aria-label')) || '';
      const pressed = await loc.getAttribute('aria-pressed');
      if (pressed === 'true') return false;
      if (/unlike|liked|batal|disukai|reply|repost|retweet|bookmark|share|quote|view|follow/i.test(al)) {
        return false;
      }
      return /\b(like|likes|suka)\b/i.test(al);
    }
  );
  if (byAria) return byAria;

  // 3. Fallback: 3rd button in post engagement bar [role="group"] (Reply, Repost, Like, Bookmark, Share)
  const groups = scope.locator('[role="group"]');
  const gCount = Math.min(await groups.count().catch(() => 0), 6);
  for (let i = 0; i < gCount; i++) {
    const g = groups.nth(i);
    if (!(await g.isVisible().catch(() => false))) continue;
    if (await isInsideXNavOrSidebar(g)) continue;
    const btns = g.locator('button, [role="button"]');
    const bCount = await btns.count().catch(() => 0);
    if (bCount >= 4 && bCount <= 6) {
      const third = btns.nth(2);
      if (await third.isVisible().catch(() => false)) {
        return third;
      }
    }
  }
  return null;
}

function parseLeadingCount(str) {
  const m = String(str || '').replace(/,/g, '').match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

async function executeXLikeAction(p, page, order) {
  const targetUrl = normalizeXTargetUrl(order.target_url, order.target, 'like');
  if (!targetUrl) throw new Error('URL target postingan X (Twitter) kosong.');

  log(`[X] Membuka post ${targetUrl}`, p.name);
  await gotoXWithRetry(p, page, targetUrl);
  await sleep(randomBetween(2800, 4400));

  const sec = await detectXSecurityState(page);
  if (sec.blocked) {
    const err = new Error(sec.reason);
    err.code = sec.code;
    throw err;
  }

  const primaryCol = page.locator('[data-testid="primaryColumn"]').first();
  await primaryCol.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
  const primary = (await primaryCol.isVisible().catch(() => false)) ? primaryCol : page.locator('main').first();

  const bodyText = await page.locator('body').innerText().catch(() => '');
  if (/this page doesn'?t exist|this post was deleted|hmm\.\.\.this page doesn/i.test(bodyText)) {
    const err = new Error('Postingan target X tidak tersedia / dihapus.');
    err.code = 'X_TARGET_UNAVAILABLE';
    throw err;
  }

  const statusId = extractXStatusId(targetUrl);
  const article = statusId
    ? primary.locator('article[data-testid="tweet"], article').filter({ has: page.locator(`a[href*="/status/${statusId}"]`) }).first()
    : primary.locator('article[data-testid="tweet"], article').first();
  await article.waitFor({ state: 'visible', timeout: 12000 }).catch(() => {});
  const scope = (await article.isVisible().catch(() => false)) ? article : primary;

  if (await findXUnlikeButton(scope)) {
    log('[X] Postingan sudah di-Like sebelumnya.', p.name);
    return;
  }

  let likeBtn = null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !likeBtn) {
    if (await findXUnlikeButton(scope)) {
      log('[X] Postingan sudah di-Like sebelumnya.', p.name);
      return;
    }
    likeBtn = await findXLikeButton(scope);
    if (!likeBtn && scope !== primary) {
      likeBtn = await findXLikeButton(primary);
    }
    if (!likeBtn) await sleep(600);
  }

  if (!likeBtn) {
    const err = new Error(`Tombol Like X tidak ditemukan di ${page.url()}`);
    err.code = 'X_LIKE_BTN_NOT_FOUND';
    throw err;
  }

  const beforeAria = (await likeBtn.getAttribute('aria-label').catch(() => '')) || '';
  const beforeText = (await likeBtn.innerText().catch(() => '')).trim();
  const beforeCount = parseLeadingCount(beforeText || beforeAria);
  const beforeTestId = (await likeBtn.getAttribute('data-testid').catch(() => '')) || '';

  await humanMoveAndClick(page, likeBtn);

  let liked = false;
  for (let i = 0; i < 10; i++) {
    await sleep(900);
    const postSec = await detectXSecurityState(page);
    if (postSec.blocked) {
      const err = new Error(postSec.reason);
      err.code = postSec.code;
      throw err;
    }
    if (await findXUnlikeButton(scope)) {
      liked = true;
      break;
    }
    if (scope !== primary && (await findXUnlikeButton(primary))) {
      liked = true;
      break;
    }
    const afterPressed = await likeBtn.getAttribute('aria-pressed').catch(() => null);
    const afterTestId = (await likeBtn.getAttribute('data-testid').catch(() => '')) || '';
    const afterAria = (await likeBtn.getAttribute('aria-label').catch(() => '')) || '';
    const afterText = (await likeBtn.innerText().catch(() => '')).trim();
    const afterCount = parseLeadingCount(afterText || afterAria);
    if (
      afterPressed === 'true' ||
      (afterTestId === 'unlike' && beforeTestId !== 'unlike') ||
      (/unlike|liked|batal|disukai/i.test(afterAria) && !/unlike|liked|batal|disukai/i.test(beforeAria)) ||
      (beforeCount != null && afterCount != null && afterCount === beforeCount + 1)
    ) {
      liked = true;
      break;
    }
  }
  if (!liked) {
    const err = new Error('Klik Like X belum berubah menjadi aktif.');
    err.code = 'X_LIKE_NOT_APPLIED';
    throw err;
  }
  log('[X] Like sukses dikonfirmasi di UI X!', p.name);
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
    platform: 'pr',
    xMode: 'all',
    autoRunning: AUTO_START_ENV,
    autoWithdrawMin: 0,
    stats: {
      completed: 0,
      failed: 0,
      skipped: 0,
      earnedUsd: 0,
      lastTaskAt: null,
      lastWithdrawAt: null,
      lastError: null,
    },
  };
}

function loadProfileState(stateFile) {
  try {
    if (fs.existsSync(stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const def = defaultProfileState();
      const xMode = parsed.xMode === 'off' || parsed.xMode === 'follow' || parsed.xMode === 'all' ? parsed.xMode : 'all';
      return {
        platform: parsed.platform === 'vboost' ? 'vboost' : 'pr',
        xMode,
        autoRunning: typeof parsed.autoRunning === 'boolean' ? parsed.autoRunning : def.autoRunning,
        autoWithdrawMin: Number.isFinite(Number(parsed.autoWithdrawMin)) ? Number(parsed.autoWithdrawMin) : 0,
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
  const vbFile = opts.vbFile || path.join(dir, 'cookies-vboost.json');
  const igFile = opts.igFile || path.join(dir, 'cookies-instagram.json');
  const xFile = opts.xFile || path.join(dir, 'cookies-x.json');
  const proxyFile = opts.proxyFile || path.join(dir, 'proxy.txt');
  const walletFile = opts.walletFile || path.join(dir, 'wallet.txt');
  const stateFile = opts.stateFile || path.join(dir, 'state.json');

  const loadedState = loadProfileState(stateFile);
  if (opts.platform === 'vboost' || opts.platform === 'pr') {
    loadedState.platform = opts.platform;
  }

  const runner = {
    name: cleanName,
    dir,
    prFile,
    vbFile,
    igFile,
    xFile,
    proxyFile,
    walletFile,
    stateFile,
    state: loadedState,
    context: null,
    page: null,
    dedicatedBrowser: null,
    cookieSignature: '',
    tasksSinceLaunch: 0,
    tasksUntilWarmup: 0,
    currentTaskLabel: 'Idle',
    consecutiveActionBlocked: 0,
    consecutiveNavTimeouts: 0,
    breakUntil: { ig_follow: 0, x_follow: 0, x_like: 0 },
    xPausedUntil: 0,
    stopRequested: false,
    withdrawInProgress: false,
    lastWdCheckAt: 0,
    wdAlertBalance: 0,
    surfActive: false,
    surfContext: null,
    surfPage: null,
    surfDedicated: null,
    surfTimer: null,
    surfStartedAt: 0,
    surfTabsVisited: 0,
    surfCode: '',
    surfStatus: 'OFF',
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

// =============================================================================
// VBoost.io Isolated Browser Worker (separate IG account per profile)
// =============================================================================

const VBOOST_CABINET_URL = 'https://vboost.io/cabinet';
const VBOOST_TASKS_URL = 'https://vboost.io/cabinet/tasks';
const VBOOST_SOCIAL_URL = 'https://vboost.io/cabinet/social';

async function getOrCreateVboostPage(p, cookies) {
  const signature = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        plat: 'vboost',
        vb: cookies.vbList.map((c) => `${c.name}=${c.value}`),
        ig: cookies.igList.map((c) => `${c.name}=${c.value}`),
        px: cookies.proxyRaw,
      })
    )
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
    log(`[VB] Membuka browser terisolasi dengan proxy ${cookies.proxy.server}...`, p.name);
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
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9,id;q=0.8' },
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

  const hwCores = randomBetween(4, 8);
  await context.addInitScript((cores) => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en', 'id'] });
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => cores });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => cores });
  }, hwCores);

  await context.addCookies([
    ...toPlaywrightCookies(cookies.vbList, '.vboost.io'),
    ...toPlaywrightCookies(cookies.igList, '.instagram.com'),
  ]);

  const page = await context.newPage();
  page.setDefaultTimeout(25000);

  p.context = context;
  p.page = page;
  p.dedicatedBrowser = dedicated;
  p.cookieSignature = signature;
  p.tasksSinceLaunch = 0;
  return page;
}

function isVboostLoginRedirect(url, bodyText) {
  const u = String(url || '').toLowerCase();
  const t = String(bodyText || '');
  if (u.includes('auth=login') || u.includes('/login') || u.includes('/signin')) return true;
  if (/sign in|log in|create account|forgot password/i.test(t) && !/balance|tasks|withdraw|cabinet|earnings/i.test(t)) {
    return true;
  }
  return false;
}

function parseVboostStats(bodyText) {
  const t = String(bodyText || '');
  const mainMatch = t.match(/Main:\s*\$([\d.,]+)/i);
  const adMatch = t.match(/Ad:\s*\$([\d.,]+)/i);
  const followMatch = t.match(/\bFollow\s*\((\d+)\)/i);
  const inProgMatch = t.match(/In progress\s*\((\d+)\)/i);
  return {
    mainBalance: mainMatch ? mainMatch[1] : null,
    adBalance: adMatch ? adMatch[1] : null,
    followCount: followMatch ? Number(followMatch[1]) : null,
    inProgressCount: inProgMatch ? Number(inProgMatch[1]) : 0,
  };
}

function parseVboostInProgressInfo(cardText) {
  const t = String(cardText || '');
  const rewardMatch = t.match(/\$([\d.,]+)/);
  const reward = rewardMatch ? Number(rewardMatch[1].replace(',', '.')) : 0;

  let actionType = '';
  const actionMatch = t.match(/(?:^|\n)[^\w\n]*(Follow|Like comment|Like|Report|View|Comment)\s*·\s*\$/i);
  if (actionMatch) {
    actionType = actionMatch[1].trim().toLowerCase();
  }

  let username = '';
  const lines = t
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    if (/(?:^|[^\w])(Follow|Like comment|Like|Report|View|Comment)\b/i.test(lines[i]) && /\$|·/.test(lines[i]) && i > 0) {
      for (let j = i - 1; j >= 0; j--) {
        const cand = lines[j].replace(/^@+/, '').trim();
        if (
          /^[a-zA-Z0-9._]{2,30}$/.test(cand) &&
          !/^(in|progress|follow|like|view|comment|start|hide|report|cancel|settings|account)$/i.test(cand)
        ) {
          username = cand;
          break;
        }
      }
      if (username) break;
    }
  }
  // Secondary fallback: line right before "Follow" even without price separator
  if (!username) {
    for (let i = 0; i < lines.length; i++) {
      if (/(?:^|[^\w])Follow\b/i.test(lines[i]) && i > 0) {
        for (let j = i - 1; j >= 0; j--) {
          const cand = lines[j].replace(/^@+/, '').trim();
          if (
            /^[a-zA-Z0-9._]{2,30}$/.test(cand) &&
            !/^(in|progress|follow|like|view|comment|start|hide|report|cancel|settings|account)$/i.test(cand)
          ) {
            username = cand;
            break;
          }
        }
        if (username) break;
      }
    }
  }
  return { username, actionType, reward: Number.isFinite(reward) ? reward : 0 };
}

async function cancelVboostInProgress(page) {
  try {
    await page.bringToFront().catch(() => {});
    const cancelBtn = page.getByRole('button', { name: /^cancel$/i }).first();
    if (await cancelBtn.isVisible().catch(() => false)) {
      await cancelBtn.click({ timeout: 6000 }).catch(() => {});
      await sleep(1500);
      // Confirm cancel modal if any appears
      const confirmCancel = page.getByRole('button', { name: /^(yes|confirm|cancel task|ok)$/i }).first();
      if (await confirmCancel.isVisible().catch(() => false)) {
        await confirmCancel.click({ timeout: 4000 }).catch(() => {});
        await sleep(1200);
      }
    }
  } catch {
    // ignore cancel error
  }
}

async function attachVboostScreenshot(page, filePath) {
  // 1. Direct <input type="file"> (works even when hidden behind "Choose screenshot" label)
  const fileInput = page.locator('input[type="file"]').first();
  const hasInput = (await fileInput.count().catch(() => 0)) > 0;
  if (hasInput) {
    await fileInput.setInputFiles(filePath);
    return true;
  }

  // 2. Fallback: click "Choose screenshot" and catch filechooser event
  const chooseBtn = page
    .locator('button, label, a, [role="button"]')
    .filter({ hasText: /choose screenshot|attach|upload screenshot/i })
    .first();
  if (await chooseBtn.isVisible().catch(() => false)) {
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 8000 }),
      chooseBtn.click({ timeout: 8000 }),
    ]);
    await chooser.setFiles(filePath);
    return true;
  }
  return false;
}

async function isOnVboostInstagramTaskList(page) {
  const txt = await page.locator('body').innerText().catch(() => '');
  if (/submit screenshot|open target/i.test(txt)) return true;
  if (/\bFollow\s*\(\d+\)/i.test(txt) && /\bAll\s*\(\d+\)/i.test(txt)) return true;
  if (/^start$/im.test(txt) && /\bFollow\b/i.test(txt) && !/Social media tasks/i.test(txt)) return true;
  return false;
}

async function openVboostInstagramTasksPage(page, p = null) {
  if (await isOnVboostInstagramTaskList(page)) return true;

  // Try clicking the "Instagram" card or left-sidebar link shown on /cabinet/social
  const candidates = [
    page.locator('a[href*="/ig" i], a[href*="instagram" i]').first(),
    page.locator('a, button, [role="link"], [role="button"]').filter({ hasText: /Instagram/i }).filter({ hasText: /Account linked|\d+/i }).first(),
    page.locator('aside a, nav a').filter({ hasText: /Instagram/i }).first(),
    page.locator('a, button').filter({ hasText: /^\s*Instagram\s*$/i }).first(),
    page.getByText('Instagram', { exact: true }).first(),
  ];

  for (const loc of candidates) {
    if (await loc.isVisible().catch(() => false)) {
      if (p) log('[VB] Membuka kategori Instagram dari menu VBoost...', p.name);
      await loc.click({ timeout: 8000 }).catch(() => {});
      for (let i = 0; i < 6; i++) {
        await sleep(900);
        if (await isOnVboostInstagramTaskList(page)) return true;
      }
    }
  }

  return await isOnVboostInstagramTaskList(page);
}

async function runVboostProfileCycle(p, cookies) {
  p.currentTaskLabel = '[VB] Scan tugas Follow...';
  const page = await getOrCreateVboostPage(p, cookies);

  const curUrl = page.url().toLowerCase();
  if (!curUrl.includes('vboost.io/cabinet')) {
    await page.goto(VBOOST_SOCIAL_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(randomBetween(3000, 4500));
  } else {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    await sleep(randomBetween(2500, 3800));
  }

  let bodyText = await page.locator('body').innerText().catch(() => '');
  if (isVboostLoginRedirect(page.url(), bodyText)) {
    const shot = await captureSafeScreenshot(page);
    p.state.autoRunning = false;
    saveProfileState(p);
    await closeProfileContext(p);
    await sendPhoto(
      shot,
      `🚨 [${p.name}] [VB] Cookie VBoost.io tidak valid / logout!\nKirim /setvb ${p.name} lalu /run ${p.name}.`,
      true
    );
    return;
  }

  // If sitting on the "Social media tasks" hub (/cabinet/social), click Instagram card / sidebar link first!
  await openVboostInstagramTasksPage(page, p);

  // Check if a Follow task is already "In progress (1)" (matches screenshot 2)
  const submitScreenshotBtn = page.getByRole('button', { name: /submit screenshot/i }).first();
  const openTargetBtn = page
    .locator('a, button')
    .filter({ hasText: /open target/i })
    .first();
  let hasInProgress =
    (await submitScreenshotBtn.isVisible().catch(() => false)) ||
    (await openTargetBtn.isVisible().catch(() => false));

  if (!hasInProgress) {
    // Strictly select the "Follow (N)" pill filter (matches screenshot 1)
    const followPill = page
      .locator('button, [role="tab"], [role="button"], a')
      .filter({ hasText: /Follow\s*\(\d+\)/i })
      .first();
    if (await followPill.isVisible().catch(() => false)) {
      await followPill.click({ timeout: 6000 }).catch(() => {});
      await sleep(randomBetween(1500, 2500));
    } else {
      const followAlt = page.getByRole('button', { name: /follow\s*\(\d+\)/i }).first();
      if (await followAlt.isVisible().catch(() => false)) {
        await followAlt.click({ timeout: 6000 }).catch(() => {});
        await sleep(randomBetween(1500, 2500));
      }
    }

    bodyText = await page.locator('body').innerText().catch(() => '');
    let vbStats = parseVboostStats(bodyText);

    // If still not on Instagram task list, try /cabinet/tasks once as fallback
    const startBtn = page.getByRole('button', { name: /^start$/i }).first();
    if (!(await startBtn.isVisible().catch(() => false)) && !page.url().includes('/cabinet/tasks') && vbStats.followCount == null) {
      await page.goto(VBOOST_TASKS_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(randomBetween(2500, 3500));
      await openVboostInstagramTasksPage(page, p);
      const followPill2 = page.getByRole('button', { name: /follow\s*\(\d+\)/i }).first();
      if (await followPill2.isVisible().catch(() => false)) {
        await followPill2.click({ timeout: 6000 }).catch(() => {});
        await sleep(1800);
      }
      bodyText = await page.locator('body').innerText().catch(() => '');
      vbStats = parseVboostStats(bodyText);
    }

    const startBtnReady = page.getByRole('button', { name: /^start$/i }).first();
    if (!(await startBtnReady.isVisible().catch(() => false))) {
      const now = Date.now();
      if (now - (p.lastVbEmptyShotAt || 0) > 15 * 60 * 1000) {
        p.lastVbEmptyShotAt = now;
        const shot = await captureSafeScreenshot(page);
        await sendPhoto(
          shot,
          `ℹ️ [${p.name}] [VB] Tidak ada tugas Follow tersedia${vbStats.followCount != null ? ` (Follow: ${vbStats.followCount})` : ''}.${vbStats.mainBalance ? ` Saldo Main: $${vbStats.mainBalance}` : ''}`
        );
      }
      p.currentTaskLabel = `[VB] Standby (${globalState.delaySec}d)`;
      await sleep(globalState.delaySec * 1000);
      return;
    }

    log(`[VB] Menekan Start pada tugas Follow...`, p.name);
    await startBtnReady.click({ timeout: 8000 });
    await sleep(randomBetween(2200, 3400));

    hasInProgress =
      (await submitScreenshotBtn.isVisible().catch(() => false)) ||
      (await openTargetBtn.isVisible().catch(() => false));
    if (!hasInProgress) {
      const shot = await captureSafeScreenshot(page);
      await sendPhoto(
        shot,
        `⚠️ [${p.name}] [VB] Setelah klik Start, kartu "In progress" belum muncul. Cek screenshot.`
      );
      await sleep(globalState.delaySec * 1000);
      return;
    }
  }

  // Extract username, actionType & reward from the In progress section text
  const fullText = await page.locator('body').innerText().catch(() => '');
  const inProgSection = fullText.match(/In progress[\s\S]{0,600}/i)?.[0] || fullText;
  const taskInfo = parseVboostInProgressInfo(inProgSection);
  if (taskInfo.actionType && taskInfo.actionType !== 'follow') {
    log(`[VB] Tugas In progress bukan Follow (${taskInfo.actionType}), membatalkan...`, p.name);
    await cancelVboostInProgress(page);
    await notify(`ℹ️ [${p.name}] [VB] Tugas "${taskInfo.actionType}" dibatalkan otomatis (mode Follow-only).`);
    await sleep(randomBetween(2000, 3500));
    return;
  }
  let taskUsername = taskInfo.username;
  let taskLabel = taskUsername ? `@${taskUsername}` : 'target';
  const taskReward = Number(taskInfo.reward || 0);

  // Periodic warm-up scroll on this profile's separate IG account
  if (globalState.warmupEnabled && p.tasksUntilWarmup <= 0) {
    const wuPage = await page.context().newPage();
    try {
      await warmUpHomeFeed(p, wuPage, 'awal/sela VB');
      p.tasksUntilWarmup = nextWarmupInterval();
    } catch {
      // ignore warm-up failure
    } finally {
      await wuPage.close().catch(() => {});
    }
  }

  let igPage = null;
  let openedPopup = false;
  let targetUrl = '';
  let proofPath = '';
  p.currentTaskLabel = `[VB] Follow ${taskLabel}...`;

  try {
    // 1. Open target via "Open target ↗" button/link (or fallback to https://www.instagram.com/<username>/)
    const openLoc = page
      .locator('a, button')
      .filter({ hasText: /open target/i })
      .first();
    if (await openLoc.isVisible().catch(() => false)) {
      const href = await openLoc.getAttribute('href').catch(() => null);
      if (href && /instagram\.com/i.test(href)) {
        targetUrl = href;
        igPage = await page.context().newPage();
        igPage.setDefaultTimeout(25000);
        openedPopup = true;
      } else {
        const popupPromise = page.context().waitForEvent('page', { timeout: 10000 }).catch(() => null);
        await openLoc.click({ timeout: 8000 });
        const popup = await popupPromise;
        if (popup) {
          igPage = popup;
          openedPopup = true;
          await igPage.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
          await sleep(1800);
          targetUrl = igPage.url();
        }
      }
    }

    if (!targetUrl && taskUsername) {
      targetUrl = `https://www.instagram.com/${taskUsername}/`;
      igPage = await page.context().newPage();
      igPage.setDefaultTimeout(25000);
      openedPopup = true;
    }

    if (!taskUsername && targetUrl && !isNonProfileIgUrl(targetUrl)) {
      const slug = extractIgUsernameSlug(targetUrl);
      if (slug) {
        taskUsername = slug;
        taskLabel = `@${slug}`;
        p.currentTaskLabel = `[VB] Follow ${taskLabel}...`;
      }
    }

    if (!igPage || !targetUrl || !/instagram\.com/i.test(targetUrl)) {
      const shot = await captureSafeScreenshot(page);
      await sendPhoto(
        shot,
        `⚠️ [${p.name}] [VB] Gagal membuka target Instagram (${taskLabel}). Cek screenshot.`
      );
      await sleep(globalState.delaySec * 1000);
      return;
    }

    if (isNonProfileIgUrl(targetUrl)) {
      log(`[VB] Target bukan profil Instagram (${targetUrl}), membatalkan tugas...`, p.name);
      await cancelVboostInProgress(page);
      await notify(`ℹ️ [${p.name}] [VB] Tugas dibatalkan karena target bukan profil IG: ${targetUrl}`);
      await sleep(randomBetween(2000, 3500));
      return;
    }

    // 2. Execute Follow + security/action-block checks
    await executeFollowAction(p, igPage, {
      action: FOLLOW_ONLY_ACTION,
      target_url: targetUrl,
      target: taskUsername || '',
    });

    // 3. Wait for button state to show "Following" / "Requested", scroll to top, take real proof screenshot
    await sleep(randomBetween(2200, 3200));
    await igPage.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await sleep(600);
    await igPage.setViewportSize({ width: 430, height: 860 }).catch(() => {});
    await sleep(500);

    const proofBuf = await igPage.screenshot({ type: 'jpeg', quality: 82 });
    proofPath = path.join(os.tmpdir(), `vb-proof-${p.name}-${Date.now()}.jpg`);
    fs.writeFileSync(proofPath, proofBuf);

    if (openedPopup && !igPage.isClosed()) {
      await igPage.close().catch(() => {});
      igPage = null;
    }

    // 4. Upload proof screenshot to VBoost "Choose screenshot" & click "Submit screenshot"
    await page.bringToFront().catch(() => {});
    await sleep(randomBetween(800, 1400));
    const attached = await attachVboostScreenshot(page, proofPath);
    if (!attached) {
      throw new Error('Input upload "Choose screenshot" tidak ditemukan di halaman VBoost.');
    }

    // Wait up to 8s until "Submit screenshot" button is enabled
    const submitBtn = page.getByRole('button', { name: /submit screenshot/i }).first();
    let canSubmit = false;
    for (let i = 0; i < 16; i++) {
      if ((await submitBtn.isVisible().catch(() => false)) && !(await submitBtn.isDisabled().catch(() => true))) {
        canSubmit = true;
        break;
      }
      await sleep(500);
    }
    if (!canSubmit) {
      throw new Error('Tombol "Submit screenshot" tetap nonaktif setelah upload bukti.');
    }

    await submitBtn.click({ timeout: 10000 });
    await sleep(randomBetween(3200, 4800));

    // Verify "Submit screenshot" disappeared (task submitted!)
    const stillOpen = await submitBtn.isVisible().catch(() => false);
    if (stillOpen) {
      const checkShot = await captureSafeScreenshot(page);
      await sendPhoto(
        checkShot,
        `⚠️ [${p.name}] [VB] Screenshot bukti sudah di-submit untuk ${taskLabel}, tapi kartu masih tampil — cek layar.`
      );
      await sleep(globalState.delaySec * 1000);
      return;
    }

    p.tasksSinceLaunch += 1;
    p.tasksUntilWarmup -= 1;
    p.consecutiveActionBlocked = 0;
    p.state.stats.completed += 1;
    p.state.stats.earnedUsd += taskReward;
    p.state.stats.lastTaskAt = `${nowTimeStr()} (VB ${taskLabel})`;
    p.state.stats.lastError = null;
    saveProfileState(p);

    const afterStats = parseVboostStats(await page.locator('body').innerText().catch(() => ''));
    log(`[VB] Submit bukti sukses (${taskLabel}, +$${taskReward.toFixed(4)}).`, p.name);
    if (globalState.notifyEachTask) {
      await notify(
        `✅ [${p.name}] [VB] Follow ${taskLabel} +$${taskReward.toFixed(4)} (bukti screenshot terkirim!) | Total: ${p.state.stats.completed}${afterStats.mainBalance ? ` | Main: $${afterStats.mainBalance}` : ''}`
      );
    }
  } catch (taskErr) {
    const errCode = taskErr.code || '';
    const errMsg = taskErr.message || String(taskErr);
    log(`[VB] Gagal tugas ${taskLabel}: ${errCode ? `${errCode} - ` : ''}${errMsg}`, p.name);
    p.state.stats.failed += 1;
    p.state.stats.lastError = errMsg.slice(0, 180);
    saveProfileState(p);

    const errShot = await captureSafeScreenshot(igPage && !igPage.isClosed() ? igPage : page);
    if (openedPopup && igPage && !igPage.isClosed()) {
      await igPage.close().catch(() => {});
      igPage = null;
    }

    // Cancel stuck In progress task on VBoost before reporting/continuing
    await cancelVboostInProgress(page);

    if (errCode === 'IG_ACTION_BLOCKED') {
      p.consecutiveActionBlocked += 1;
      await closeProfileContext(p);
      if (p.consecutiveActionBlocked >= MAX_CONSECUTIVE_ACTION_BLOCKED) {
        p.state.autoRunning = false;
        saveProfileState(p);
        await sendPhoto(
          errShot,
          `🚨 [${p.name}] [VB] BERHENTI AMAN: IG_ACTION_BLOCKED ${p.consecutiveActionBlocked}x berturut-turut (${taskLabel})\n${errMsg}`,
          true
        );
      } else {
        await sendPhoto(
          errShot,
          `⚠️ [${p.name}] [VB] IG_ACTION_BLOCKED (${p.consecutiveActionBlocked}/${MAX_CONSECUTIVE_ACTION_BLOCKED}) pada ${taskLabel}\n${errMsg}\nTugas dibatalkan, lanjut cari tugas lain...`
        );
      }
    } else if (/IG_CHALLENGE_REQUIRED|IG_LOGIN_REQUIRED/i.test(errCode)) {
      p.state.autoRunning = false;
      saveProfileState(p);
      await closeProfileContext(p);
      await sendPhoto(
        errShot,
        `🚨 [${p.name}] [VB] BERHENTI AMAN (${errCode}) pada ${taskLabel}:\n${errMsg}`,
        true
      );
    } else if (errCode === 'IG_NAV_TIMEOUT') {
      if ((p.consecutiveNavTimeouts || 0) >= 2) {
        log(`[VB] ${p.consecutiveNavTimeouts}x timeout berturut-turut, mereset sesi browser...`, p.name);
        await closeProfileContext(p);
        p.consecutiveNavTimeouts = 0;
      }
      await sendPhoto(
        errShot,
        `⚠️ [${p.name}] [VB] Timeout membuka IG (${taskLabel}) — tugas dibatalkan, lanjut tugas berikutnya.\n${errMsg}`
      );
      await sleep(6000);
    } else if (errShot) {
      await sendPhoto(errShot, `⚠️ [${p.name}] [VB] Error tugas ${taskLabel} (dibatalkan):\n${errMsg}`);
    }
  } finally {
    if (openedPopup && igPage && !igPage.isClosed()) {
      await igPage.close().catch(() => {});
    }
    if (proofPath) {
      try {
        if (fs.existsSync(proofPath)) fs.unlinkSync(proofPath);
      } catch {
        // ignore temp cleanup failure
      }
    }
  }

  const delayMs = globalState.delaySec * 1000 + randomBetween(1000, 3500);
  p.currentTaskLabel = `[VB] Jeda ${Math.round(delayMs / 1000)}d`;
  await sleep(delayMs);
}

async function runProfileLoop(p) {
  log(`Worker profil aktif (${getPlatformBadge(p)}, siap jalan paralel).`, p.name);
  // Stagger startup slightly so simultaneous profiles don't hit API at the exact same millisecond
  await sleep(randomBetween(500, 2500));

  while (!isShuttingDown && profiles.has(p.name)) {
    if (!p.state.autoRunning) {
      p.currentTaskLabel = 'Dijeda';
      await sleep(2000);
      continue;
    }

    const cookies = loadProfileCookies(p);
    if (getProfilePlatform(p) === 'vboost') {
      if (cookies.vbList.length === 0 || cookies.igList.length === 0) {
        p.currentTaskLabel = '[VB] Menunggu cookies';
        p.state.stats.lastError = 'cookies-vboost.json / cookies-instagram.json belum diisi';
        await sleep(15000);
        continue;
      }
      p.stopRequested = false;
      try {
        await runVboostProfileCycle(p, cookies);
      } catch (vbErr) {
        log(`[VB] Loop error: ${vbErr.message}`, p.name);
        p.state.stats.lastError = vbErr.message.slice(0, 180);
        saveProfileState(p);
        await sleep(12000);
      }
      continue;
    }

    const hasIg = cookies.igList.length > 0;
    const xMode = getProfileXMode(p);
    const hasX = isProfileXEnabled(p, cookies) && Date.now() >= (p.xPausedUntil || 0);

    if (!cookies.prHeader || (!hasIg && !isProfileXEnabled(p, cookies))) {
      p.currentTaskLabel = 'Menunggu cookies';
      p.state.stats.lastError = 'cookies-pr.json & (cookies-instagram.json / cookies-x.json) belum diisi';
      await sleep(15000);
      continue;
    }

    p.stopRequested = false;
    let taskSucceeded = false;

    try {
      p.currentTaskLabel = hasX && hasIg ? 'Scan IG + X...' : hasX ? 'Scan tugas X...' : 'Scan antrean Follow...';
      const queue = await fetchPrTasks(cookies.prHeader, {
        includeIg: hasIg,
        includeX: hasX,
        xMode,
      });

      const now = Date.now();
      if (!p.breakUntil) p.breakUntil = { ig_follow: 0, x_follow: 0, x_like: 0 };

      if (queue.igBreakInfo?.isBreak && queue.igBreakInfo.waitSec >= 60) {
        p.breakUntil.ig_follow = Math.max(p.breakUntil.ig_follow || 0, now + queue.igBreakInfo.waitSec * 1000);
      }
      if (queue.xBreakInfo?.isBreak && queue.xBreakInfo.waitSec >= 60) {
        const until = now + queue.xBreakInfo.waitSec * 1000;
        p.breakUntil.x_follow = Math.max(p.breakUntil.x_follow || 0, until);
        p.breakUntil.x_like = Math.max(p.breakUntil.x_like || 0, until);
      }
      if (queue.breakInfo?.isBreak && queue.breakInfo.waitSec >= 60 && !hasX) {
        await runHumanBreakSession(p, cookies, queue.breakInfo.waitSec, queue.breakInfo.label);
        continue;
      }

      const activeBucket = queue.active ? getTaskBucket(queue.active) : '';
      if (queue.active && !activeBucket) {
        const msg = `Ada tugas aktif non-supported (#${queue.active.order_id} ${queue.active.platform} ${queue.active.action}). Selesaikan manual dulu.`;
        log(msg, p.name);
        p.state.autoRunning = false;
        saveProfileState(p);
        await notify(`[${p.name}] PERINGATAN:\n${msg}`, true);
        continue;
      }

      let currentOrder = null;

      if (queue.active && activeBucket) {
        log(`Melanjutkan tugas aktif ${getTaskDisplayLabel(queue.active)} #${queue.active.order_id}`, p.name);
        currentOrder = {
          ...queue.active,
          bucket: activeBucket,
          reward: Number(queue.active.reward || 0),
          submit_after_sec: 5,
        };
      } else {
        const eligibleTasks = queue.tasks.filter((t) => {
          const b = getTaskBucket(t);
          if (!b) return false;
          if (now < (p.skippedUntil.get(t.id) || 0)) return false;
          if (now < (p.breakUntil[b] || 0)) return false;
          return true;
        });

        const bucketRank = { x_follow: 3, ig_follow: 2, x_like: 1 };
        const candidates = eligibleTasks.sort((a, b) => {
          const rewDiff = Number(b.reward || 0) - Number(a.reward || 0);
          if (Math.abs(rewDiff) > 0.00001) return rewDiff;
          const rankDiff = (bucketRank[getTaskBucket(b)] || 0) - (bucketRank[getTaskBucket(a)] || 0);
          if (rankDiff !== 0) return rankDiff;
          return Number(b.left || 0) - Number(a.left || 0);
        });

        if (candidates.length === 0) {
          // Check if ALL active buckets are on hourly break
          const activeBreaks = [];
          if (hasIg && (p.breakUntil.ig_follow || 0) > now) activeBreaks.push(p.breakUntil.ig_follow - now);
          if (hasX && (p.breakUntil.x_follow || 0) > now) activeBreaks.push(p.breakUntil.x_follow - now);
          if (hasX && xMode === 'all' && (p.breakUntil.x_like || 0) > now) activeBreaks.push(p.breakUntil.x_like - now);
          const allEnabledCount = (hasIg ? 1 : 0) + (hasX ? (xMode === 'all' ? 2 : 1) : 0);

          if (allEnabledCount > 0 && activeBreaks.length >= allEnabledCount) {
            const minWaitSec = Math.max(60, Math.ceil(Math.min(...activeBreaks) / 1000));
            if (hasIg) {
              await runHumanBreakSession(p, cookies, minWaitSec, 'HOURLY_LIMIT');
            } else {
              p.currentTaskLabel = `Break X (${Math.ceil(minWaitSec / 60)}m)`;
              await notify(`⏳ [${p.name}] Semua antrean X limit. Menunggu ${Math.ceil(minWaitSec / 60)} menit lalu otomatis lanjut.`);
              await interruptibleSleep(p, minWaitSec * 1000);
            }
            continue;
          }

          p.currentTaskLabel = `Standby (${globalState.delaySec}d)`;
          await sleep(globalState.delaySec * 1000);
          continue;
        }

        const loginInfo = await verifyLogins(cookies);
        let didFullBreak = false;

        for (const next of candidates.slice(0, 12)) {
          if (p.stopRequested || isShuttingDown) break;
          const bucket = getTaskBucket(next);
          if (Date.now() < (p.breakUntil[bucket] || 0)) continue;
          const isXTask = bucket === 'x_follow' || bucket === 'x_like';
          const socialAccountId = isXTask
            ? loginInfo.xSocialAccount?.id
            : loginInfo.igSocialAccount?.id;
          const label = getTaskDisplayLabel(next);

          log(`Mengambil ${label} #${next.id} sisa=${next.left} reward=$${next.reward}`, p.name);
          const startRes = await prFetch(`/api/tasks/${next.id}/start`, cookies.prHeader, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(socialAccountId ? { social_account_id: socialAccountId } : {}),
          });

          if (startRes.ok && startRes.data?.ok) {
            const startedProof = startRes.data.task?.proof_type || startRes.data.proof_type || '';
            if (startRes.data.need_screenshot === true || /^screenshot$/i.test(String(startedProof))) {
              log(`Melewatkan ${label} #${next.id} karena butuh screenshot manual.`, p.name);
              await cancelOrder(cookies.prHeader, next.id);
              p.skippedUntil.set(next.id, Date.now() + 24 * 60 * 60 * 1000);
              continue;
            }
            currentOrder = {
              order_id: next.id,
              bucket,
              platform: isXTask ? 'x' : 'instagram',
              action: bucket === 'x_like' ? 'like' : FOLLOW_ONLY_ACTION,
              target: next.target,
              target_url: startRes.data.target_url || startRes.data.task?.target_url,
              reward: Number(startRes.data.task?.worker_reward || next.reward || 0),
              send_after: startRes.data.send_after,
              submit_after_sec: Number(startRes.data.submit_after_sec || 5),
            };
            break;
          }

          const code = startRes.data?.code || '';
          log(`Gagal start ${label} #${next.id}: ${code || startRes.status} ${startRes.data?.error || ''}`, p.name);

          const startBreak = parseBreakInfo(startRes.data, startRes.rawText);
          if (startBreak.isBreak) {
            p.breakUntil[bucket] = Date.now() + startBreak.waitSec * 1000;
            const mins = Math.max(1, Math.ceil(startBreak.waitSec / 60));
            const hasOtherReady = candidates.some((t) => {
              const tb = getTaskBucket(t);
              return tb && tb !== bucket && Date.now() >= (p.breakUntil[tb] || 0);
            });
            if (hasOtherReady) {
              log(`${label} limit ${mins} menit — otomatis beralih ke antrean lain...`, p.name);
              await notify(`⏳ [${p.name}] ${label} limit ${mins} menit — lanjut otomatis ke tugas lain.`);
              continue;
            }
            if (!hasX && bucket === 'ig_follow') {
              didFullBreak = true;
              await runHumanBreakSession(p, cookies, startBreak.waitSec, startBreak.label);
              break;
            }
            continue;
          }

          if (code === 'COOLDOWN') {
            const waitSec = Math.max(3, Number(startRes.data?.wait_sec || queue.cooldownSec || 5) + 1);
            p.currentTaskLabel = `Cooldown (${waitSec}d)`;
            await sleep(waitSec * 1000);
            continue;
          }
          if (code === 'DAILY_LIMIT') {
            p.breakUntil[bucket] = Date.now() + 6 * 60 * 60 * 1000;
            await notify(`[${p.name}] Batas harian ${label} tercapai (dijeda 6 jam untuk jenis ini).`);
            continue;
          }
          if (RETRYABLE_START_CODES.has(code)) {
            p.skippedUntil.set(next.id, Date.now() + 2 * 60 * 1000);
            p.state.stats.skipped += 1;
            continue;
          }
          p.skippedUntil.set(next.id, Date.now() + 60 * 1000);
        }

        if (!currentOrder) {
          if (!didFullBreak && p.state.autoRunning) {
            p.currentTaskLabel = `Menunggu tugas (${globalState.delaySec}d)`;
            await sleep(globalState.delaySec * 1000);
          }
          continue;
        }
      }

      const orderBucket = currentOrder.bucket || getTaskBucket(currentOrder) || 'ig_follow';
      const orderLabel = getTaskDisplayLabel({ platform: currentOrder.platform, action: currentOrder.action });
      p.currentTaskLabel = `${orderLabel} #${currentOrder.order_id}`;

      try {
        const page = await getOrCreateProfilePage(p, cookies);

        if (orderBucket === 'ig_follow' && globalState.warmupEnabled && p.tasksUntilWarmup <= 0) {
          const reason = p.tasksSinceLaunch === 0 ? 'awal sesi' : 'sela tugas';
          await warmUpHomeFeed(p, page, reason);
          p.tasksUntilWarmup = nextWarmupInterval();
          p.currentTaskLabel = `${orderLabel} #${currentOrder.order_id}`;
        }

        if (orderBucket === 'x_follow') {
          await executeXFollowAction(p, page, currentOrder);
        } else if (orderBucket === 'x_like') {
          await executeXLikeAction(p, page, currentOrder);
        } else {
          await executeFollowAction(p, page, currentOrder);
        }
        p.tasksSinceLaunch += 1;
        if (orderBucket === 'ig_follow' && p.tasksUntilWarmup > 0) p.tasksUntilWarmup -= 1;

        let xProofPath = '';
        if (orderBucket === 'x_like') {
          try {
            await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
            await sleep(400);
            const proofBuf = await page.screenshot({ type: 'jpeg', quality: 82, timeout: 10000 });
            xProofPath = path.join(os.tmpdir(), `pr-xlike-${p.name}-${currentOrder.order_id}-${Date.now()}.jpg`);
            fs.writeFileSync(xProofPath, proofBuf);
          } catch {
            // proceed with api-check even if screenshot capture fails
          }
        }

        let waitMs = Math.max(3000, (currentOrder.submit_after_sec || 5) * 1000);
        if (currentOrder.send_after) {
          const rem = Date.parse(currentOrder.send_after) - Date.now() + 1200;
          if (rem > waitMs) waitMs = rem;
        }
        await sleep(Math.min(waitMs, 25000));

        let verified = false;
        let lastData = {};
        let lastStatus = 0;
        let lastRaw = '';
        let needsScreenshotFallback = false;

        try {
          for (let attempt = 1; attempt <= 4; attempt++) {
            const checkRes = await prFetch(`/api/tasks/${currentOrder.order_id}/api-check`, cookies.prHeader, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: '{}',
            });
            lastStatus = checkRes.status || 0;
            lastData = checkRes.data || {};
            lastRaw = String(checkRes.rawText || '').slice(0, 220);

            const codeLow = String(lastData.code || '').toLowerCase();
            const statusLow = String(lastData.status || '').toLowerCase();
            const errTextLow = String(lastData.error || lastData.message || lastData.reason || lastRaw || '').toLowerCase();

            if (
              lastData.approved === true ||
              lastData.in_review === true ||
              codeLow === 'queued' ||
              codeLow === 'approved' ||
              codeLow === 'submitted' ||
              codeLow === 'in_review' ||
              statusLow === 'queued' ||
              statusLow === 'approved' ||
              statusLow === 'review' ||
              statusLow === 'in_review' ||
              (lastData.ok === true && (lastData.verified === true || lastData.submitted === true))
            ) {
              verified = true;
              log(
                `Sukses ${orderLabel} #${currentOrder.order_id}: ${lastData.approved ? 'APPROVED' : (lastData.code || lastData.status || 'SUBMITTED').toString().toUpperCase()}`,
                p.name
              );
              break;
            }

            if (
              /too_fast|rechecking|not_found|not_liked|not_followed|pending|retry/.test(codeLow) ||
              /try again|still checking|not detected|belum terdeteksi/.test(errTextLow)
            ) {
              await sleep(Math.min((Number(lastData.wait || lastData.wait_sec || 6) + 1) * 1000, 15000));
              continue;
            }

            if (
              /screenshot|proof|manual|not.?supported|api.?check/.test(`${codeLow} ${errTextLow}`) ||
              lastStatus === 404 ||
              lastStatus === 405
            ) {
              needsScreenshotFallback = true;
              break;
            }

            break;
          }

          // Fallback: if PR.Social requires screenshot upload for this X Like task, submit the captured proof via UI
          if (!verified && needsScreenshotFallback && xProofPath && cookies.prList?.length > 0) {
            log(`Mencoba upload screenshot bukti ${orderLabel} #${currentOrder.order_id} ke PR.Social...`, p.name);
            let prPage = null;
            try {
              await page.context().addCookies(toPlaywrightCookies(cookies.prList, '.pr.social'));
              prPage = await page.context().newPage();
              await prPage.goto('https://pr.social/tasks', { waitUntil: 'domcontentloaded', timeout: 35000 });
              await sleep(3000);

              // Open active In progress modal if not already open
              let fileInput = prPage.locator('input[type="file"]').first();
              if ((await fileInput.count().catch(() => 0)) === 0) {
                const activeCard = prPage
                  .locator('button, a, [role="button"], div')
                  .filter({ hasText: /in progress/i })
                  .first();
                if (await activeCard.isVisible().catch(() => false)) {
                  await activeCard.click({ timeout: 6000 }).catch(() => {});
                  await sleep(2200);
                }
                fileInput = prPage.locator('input[type="file"]').first();
              }

              if ((await fileInput.count().catch(() => 0)) > 0) {
                await fileInput.setInputFiles(xProofPath);
                await sleep(2500);
                const submitBtn = prPage
                  .getByRole('button', { name: /send for review|submit|send proof|kirim|done|check my/i })
                  .first();
                if (await submitBtn.isVisible().catch(() => false)) {
                  await submitBtn.click({ timeout: 8000 });
                  await sleep(3500);
                  verified = true;
                  log(`Sukses upload bukti screenshot ${orderLabel} #${currentOrder.order_id}!`, p.name);
                }
              }
            } catch (uiErr) {
              log(`Fallback upload screenshot gagal: ${uiErr.message}`, p.name);
            } finally {
              if (prPage && !prPage.isClosed()) await prPage.close().catch(() => {});
            }
          }

          if (!verified) {
            const detail = lastData.error || lastData.message || lastData.reason || lastRaw || '';
            const codeLabel = lastData.code || `HTTP_${lastStatus || 'ERR'}`;
            const suffix = detail ? ` | ${String(detail).replace(/\s+/g, ' ').slice(0, 140)}` : '';
            if (needsScreenshotFallback) {
              p.skippedUntil.set(currentOrder.order_id, Date.now() + 24 * 60 * 60 * 1000);
            }
            throw new Error(`Verifikasi gagal (${codeLabel}${suffix})`);
          }
        } finally {
          if (xProofPath) {
            try {
              if (fs.existsSync(xProofPath)) fs.unlinkSync(xProofPath);
            } catch {
              // ignore cleanup error
            }
          }
        }

        taskSucceeded = true;
        if (orderBucket === 'ig_follow') p.consecutiveActionBlocked = 0;
        p.state.stats.completed += 1;
        p.digestCompletedSince += 1;
        p.state.stats.earnedUsd += Number(currentOrder.reward || 0);
        p.state.stats.lastTaskAt = `${nowTimeStr()} (${orderLabel} #${currentOrder.order_id})`;
        p.state.stats.lastError = null;
        saveProfileState(p);

        if (globalState.notifyEachTask) {
          await notify(
            `✅ [${p.name}] #${currentOrder.order_id} ${orderLabel} +$${Number(currentOrder.reward || 0).toFixed(4)} | Total: ${p.state.stats.completed} ($${p.state.stats.earnedUsd.toFixed(4)})`
          );
        }
        await checkAutoWithdrawAlert(p, cookies);
      } catch (taskErr) {
        const errCode = taskErr.code || '';
        const errMsg = taskErr.message || String(taskErr);
        log(`Gagal ${orderLabel} #${currentOrder.order_id}: ${errCode ? `${errCode} - ` : ''}${errMsg}`, p.name);
        p.state.stats.failed += 1;
        p.state.stats.lastError = errMsg.slice(0, 180);
        saveProfileState(p);
        const nextSkip = Date.now() + 5 * 60 * 1000;
        const prevSkip = p.skippedUntil.get(currentOrder.order_id) || 0;
        p.skippedUntil.set(currentOrder.order_id, Math.max(prevSkip, nextSkip));

        const errorShot = await captureSafeScreenshot(p.page);
        await cancelOrder(cookies.prHeader, currentOrder.order_id);

        if (/^X_(LOGIN_REQUIRED|SUSPENDED|CHALLENGE_REQUIRED)$/i.test(errCode)) {
          p.xPausedUntil = Date.now() + 24 * 60 * 60 * 1000;
          await sendPhoto(
            errorShot,
            `🚨 [${p.name}] X (Twitter) dijeda (${errCode}) pada #${currentOrder.order_id}\n${errMsg}\nKirim /setx ${p.name} untuk perbarui cookies X.${hasIg ? ' Tugas IG tetap berjalan.' : ''}`,
            true
          );
        } else if (errCode === 'X_ACTION_BLOCKED') {
          p.breakUntil[orderBucket] = Date.now() + 45 * 60 * 1000;
          await sendPhoto(
            errorShot,
            `⚠️ [${p.name}] X rate limit (${errCode}) pada ${orderLabel} #${currentOrder.order_id} — jeda X 45 menit.\n${errMsg}`
          );
        } else if (errCode === 'IG_ACTION_BLOCKED') {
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
        } else if (errCode === 'IG_NAV_TIMEOUT' || errCode === 'X_NAV_TIMEOUT') {
          if ((p.consecutiveNavTimeouts || 0) >= 2) {
            log(`${p.consecutiveNavTimeouts}x timeout berturut-turut, mereset sesi browser...`, p.name);
            await closeProfileContext(p);
            p.consecutiveNavTimeouts = 0;
          }
          if (errorShot) {
            await sendPhoto(
              errorShot,
              `⚠️ [${p.name}] Timeout ${orderLabel} #${currentOrder.order_id} (${errCode}) — lanjut tugas berikutnya.\n${errMsg}`
            );
          } else {
            await notify(
              `⚠️ [${p.name}] Timeout ${orderLabel} #${currentOrder.order_id} (${errCode}) — lanjut tugas berikutnya.\n${errMsg}`
            );
          }
          await sleep(6000);
        } else {
          if (errorShot) {
            await sendPhoto(
              errorShot,
              `⚠️ [${p.name}] Error ${orderLabel} #${currentOrder.order_id}${errCode ? ` (${errCode})` : ''}\n${errMsg}`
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
let awaitingInput = null; // { type: 'pr' | 'vb' | 'ig' | 'x', profile: string } | null
let activeXLogin = null; // { profile, context, page, dedicated, step, timer, attempts } | null

const X_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

function maskPhone(phone) {
  const s = String(phone || '').trim();
  if (s.length <= 6) return '***';
  return `${s.slice(0, 4)}***${s.slice(-3)}`;
}

async function closeActiveXLogin() {
  const cur = activeXLogin;
  activeXLogin = null;
  if (!cur) return;
  if (cur.timer) clearTimeout(cur.timer);
  try {
    if (cur.page && !cur.page.isClosed()) await cur.page.close().catch(() => {});
  } catch {
    // ignore
  }
  try {
    if (cur.context) await cur.context.close().catch(() => {});
  } catch {
    // ignore
  }
  try {
    if (cur.dedicated) await cur.dedicated.close().catch(() => {});
  } catch {
    // ignore
  }
  await maybeCloseSharedBrowser();
}

function resetXLoginTimer() {
  if (!activeXLogin) return;
  if (activeXLogin.timer) clearTimeout(activeXLogin.timer);
  activeXLogin.timer = setTimeout(async () => {
    const pName = activeXLogin?.profile || '';
    await closeActiveXLogin();
    if (pName) {
      await notify(`⏳ Sesi /loginx untuk "${pName}" kedaluwarsa (5 menit tidak ada balasan). Ditutup otomatis untuk hemat RAM.`);
    }
  }, X_LOGIN_TIMEOUT_MS);
  activeXLogin.timer.unref?.();
}

async function trySaveXCookiesFromSession(session) {
  if (!session?.context) return false;
  const p = profiles.get(session.profile);
  if (!p) return false;
  const all = await session.context.cookies(['https://x.com', 'https://twitter.com']).catch(() => []);
  const xCookies = all.filter((c) => c && /(?:^|\.)(x|twitter)\.com$/i.test(String(c.domain || '').trim()));
  const hasAuthToken = xCookies.some((c) => c.name === 'auth_token' && c.value);
  const hasCt0 = xCookies.some((c) => c.name === 'ct0' && c.value);
  if (!hasAuthToken || !hasCt0) return false;

  const formatted = xCookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || '/',
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    sameSite: c.sameSite || 'Lax',
    ...(c.expires && c.expires > 0 ? { expirationDate: Math.floor(c.expires) } : {}),
  }));

  writeSecureFile(p.xFile, JSON.stringify(formatted, null, 2));
  p.xPausedUntil = 0;
  await closeProfileContext(p);
  return true;
}

async function detectXLoginScreen(session) {
  const { page, context } = session;
  const all = await context.cookies(['https://x.com', 'https://twitter.com']).catch(() => []);
  const hasAuthToken = all.some((c) => c.name === 'auth_token' && c.value);
  const hasCt0 = all.some((c) => c.name === 'ct0' && c.value);
  if (hasAuthToken && hasCt0) return { step: 'success', text: '' };

  const url = (page.url() || '').toLowerCase();
  if (/^https?:\/\/(?:www\.)?x\.com\/home\b/.test(url)) return { step: 'success', text: '' };

  const bodyText = await page.locator('body').innerText().catch(() => '');
  const lower = bodyText.toLowerCase();

  const hasArkose =
    (await page.locator('iframe[src*="arkose" i], iframe[src*="funcaptcha" i], iframe[title*="challenge" i]').count().catch(() => 0)) > 0;
  if (hasArkose || /verify you are human|authenticate your account|complete the puzzle/i.test(lower)) {
    return { step: 'captcha', text: bodyText };
  }

  const pwdVisible = await page.locator('input[name="password"], input[type="password"]').first().isVisible().catch(() => false);
  if (pwdVisible) return { step: 'password', text: bodyText };

  const otpBoxCount = await page.locator('input[maxlength="1"]:not([type="hidden"]):not([type="checkbox"])').count().catch(() => 0);
  const ocfInput = page
    .locator('input[autocomplete="one-time-code"], input[data-testid="ocfEnterTextTextInput"], input[inputmode="numeric"], input[type="tel"], input[name="text"], input[type="text"]')
    .first();
  const ocfVisible = otpBoxCount >= 4 || (await ocfInput.isVisible().catch(() => false));
  const usePwdBtn = page
    .locator('button, [role="button"], a')
    .filter({ hasText: /use password|use a password|gunakan kata sandi|pakai kata sandi|sign in with password|login dengan kata sandi/i })
    .first();
  const hasUsePassword = await usePwdBtn.isVisible().catch(() => false);

  if (
    otpBoxCount >= 4 ||
    (ocfVisible &&
      /verification code|confirmation code|security code|we sent you a code|enter your code|enter the code|check your phone|sent a code|one-time code|kode verifikasi|kode konfirmasi|kode keamanan|kirimkan kode|tidak menerima kode|kode otp/i.test(lower))
  ) {
    return { step: 'otp', text: bodyText, hasUsePassword };
  }

  if (ocfVisible && /enter your phone number or username|unusual login|verify your identity|username or email|email or username|nomor telepon atau nama pengguna/i.test(lower)) {
    return { step: 'text', text: bodyText, hasUsePassword };
  }

  if (
    /wrong password|sorry, we could not find|incorrect|invalid code|code has expired|password salah|kata sandi salah|tidak dapat menemukan akun|suspicious|too many attempts|something went wrong/i.test(lower)
  ) {
    return { step: 'error', text: bodyText, hasUsePassword };
  }

  if (ocfVisible) {
    return { step: 'text', text: bodyText, hasUsePassword };
  }

  return { step: 'unknown', text: bodyText, hasUsePassword };
}

async function clickXUsePasswordButton(page) {
  const candidates = [
    page.locator('button, [role="button"], a').filter({
      hasText: /use password|use a password|gunakan kata sandi|pakai kata sandi|sign in with password|login dengan kata sandi/i,
    }).first(),
    page.getByText(/gunakan kata sandi|use (?:a )?password/i).first(),
  ];
  for (const loc of candidates) {
    if (await loc.isVisible().catch(() => false)) {
      await loc.click({ timeout: 8000 }).catch(() => {});
      await sleep(randomBetween(1800, 2800));
      return true;
    }
  }
  return false;
}

async function switchActiveXLoginToPassword() {
  const session = activeXLogin;
  if (!session || !session.page) {
    await notify('Tidak ada sesi /loginx yang aktif.');
    return;
  }
  const p = profiles.get(session.profile);
  const clicked = await clickXUsePasswordButton(session.page);
  if (!clicked) {
    const shot = await captureSafeScreenshot(session.page);
    await sendPhoto(
      shot,
      `⚠️ [${p?.name || session.profile}] Tombol "Gunakan kata sandi" tidak ditemukan di layar ini. Cek screenshot atau coba /loginx ${p?.name || session.profile} email_atau_username.`
    );
    return;
  }
  log('[X] Beralih ke login kata sandi ("Gunakan kata sandi")...', p?.name || session.profile);
  await reportXLoginScreenState(session);
}

async function resendActiveXLoginOtp() {
  const session = activeXLogin;
  if (!session || !session.page) {
    await notify('Tidak ada sesi /loginx yang aktif.');
    return;
  }
  const p = profiles.get(session.profile);
  const resendLoc = session.page
    .locator('button, [role="button"], a')
    .filter({ hasText: /kirim ulang|resend/i })
    .first();
  if (await resendLoc.isVisible().catch(() => false)) {
    await resendLoc.click({ timeout: 6000 }).catch(() => {});
    await sleep(2000);
    resetXLoginTimer();
    const shot = await captureSafeScreenshot(session.page);
    await sendPhoto(
      shot,
      `🔄 [${p?.name || session.profile}] Permintaan kirim ulang OTP dikirim! Jika masih belum masuk, tekan "🔑 Gunakan Kata Sandi".`,
      false,
      getXLoginOtpKeyboard()
    );
  } else {
    await notify('Tombol "Kirim ulang" tidak terlihat di layar X saat ini.');
  }
}

function getXLoginOtpKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '🔑 Gunakan Kata Sandi', callback_data: 'xlogin:usepwd' }],
      [
        { text: '🔄 Kirim Ulang OTP', callback_data: 'xlogin:resend' },
        { text: '❌ Batal', callback_data: 'xlogin:cancel' },
      ],
    ],
  };
}

async function clickXLoginSubmitButton(page) {
  const btns = [
    page.getByRole('button', { name: /^(continue|next|send code|log in|sign in|verify|confirm|submit|lanjut|lanjutkan|kirim kode|masuk|verifikasi|konfirmasi)$/i }).first(),
    page.locator('[data-testid="LoginForm_Login_Button"], [data-testid="ocfEnterTextNextButton"]').first(),
    page.locator('button[type="submit"]').first(),
  ];
  for (const loc of btns) {
    if (await loc.isVisible().catch(() => false)) {
      const disabled = await loc.isDisabled().catch(() => false);
      if (!disabled) {
        await loc.click({ timeout: 8000 }).catch(() => {});
        return true;
      }
    }
  }
  await page.keyboard.press('Enter').catch(() => {});
  return true;
}

const KNOWN_DIAL_CODES = ['+62', '+60', '+65', '+63', '+66', '+84', '+91', '+81', '+82', '+44', '+1'];

async function fillXPhoneNumberInput(page, phone) {
  // Handle optional separate country code <select> dropdown (e.g. "+1" -> "+62 Indonesia")
  const selectLoc = page.locator('select').first();
  let numberToFill = phone;
  if (phone.startsWith('+') && (await selectLoc.isVisible().catch(() => false))) {
    const dial = KNOWN_DIAL_CODES.find((c) => phone.startsWith(c));
    if (dial) {
      const matchedVal = await selectLoc
        .evaluate((sel, code) => {
          const opts = Array.from(sel.options || []);
          const found = opts.find((o) => (o.text || '').includes(code) || (o.value || '').includes(code.replace('+', '')));
          return found ? found.value : '';
        }, dial)
        .catch(() => '');
      if (matchedVal) {
        await selectLoc.selectOption(matchedVal).catch(() => {});
        await sleep(300);
        numberToFill = phone.slice(dial.length);
      }
    }
  }

  const phoneInput = page
    .locator(
      'input[type="tel"], input[inputmode="tel"], input[autocomplete="tel"], input[name*="phone" i], input[autocomplete="username"], input[name="text"], input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="search"])'
    )
    .first();
  await phoneInput.waitFor({ state: 'visible', timeout: 20000 });
  await phoneInput.click({ timeout: 5000 }).catch(() => {});
  await phoneInput.fill(numberToFill);
  return true;
}

async function reportXLoginScreenState(session) {
  const p = profiles.get(session.profile);
  if (!p) {
    await closeActiveXLogin();
    return;
  }

  const state = await detectXLoginScreen(session);
  if (state.step === 'success') {
    const saved = await trySaveXCookiesFromSession(session);
    await closeActiveXLogin();
    if (saved) {
      log(`[X] Login nomor HP + OTP berhasil, cookies-x.json tersimpan.`, p.name);
      await notify(
        `✅ [${p.name}] Login X (Twitter) berhasil! Cookies tersimpan otomatis ke cookies-x.json.\nCek status & antrean X dengan: /check ${p.name}`,
        true
      );
    } else {
      await notify(`⚠️ [${p.name}] Login X terlihat selesai tapi auth_token/ct0 belum ditemukan. Coba /setx ${p.name}.`);
    }
    return;
  }

  const shot = await captureSafeScreenshot(session.page);

  if (state.step === 'captcha') {
    await closeActiveXLogin();
    await sendPhoto(
      shot,
      `⚠️ [${p.name}] X menampilkan verifikasi anti-bot / CAPTCHA pada IP VPS ini.\nGunakan proxy berbeda (/setproxy ${p.name} ...) atau login di HP lalu kirim cookies dengan /setx ${p.name}.`
    );
    return;
  }

  if (state.step === 'otp') {
    if (session.preferPassword && state.hasUsePassword && !session.switchedToPwd) {
      session.switchedToPwd = true;
      log('[X] Mode sandi aktif — otomatis mengklik "Gunakan kata sandi"...', p.name);
      const clicked = await clickXUsePasswordButton(session.page);
      if (clicked) {
        await reportXLoginScreenState(session);
        return;
      }
    }
    session.step = 'otp';
    resetXLoginTimer();
    await sendPhoto(
      shot,
      `📩 [${p.name}] X meminta kode OTP!\nBalas dengan kode OTP jika sudah masuk.\n\nJika OTP tidak muncul, tekan tombol "🔑 Gunakan Kata Sandi" di bawah (atau ketik: sandi).`,
      false,
      getXLoginOtpKeyboard()
    );
    return;
  }

  if (state.step === 'password') {
    session.step = 'password';
    resetXLoginTimer();
    await sendPhoto(
      shot,
      `🔑 [${p.name}] X meminta password akun X kamu.\nBalas dengan password sekarang (pesan akan dihapus otomatis setelah dipakai, atau /cancel).`
    );
    return;
  }

  if (state.step === 'text') {
    session.step = 'text';
    resetXLoginTimer();
    await sendPhoto(
      shot,
      `👤 [${p.name}] X meminta konfirmasi tambahan (biasanya @username atau email akun X).\nBalas sesuai layar pada screenshot (atau /cancel).`
    );
    return;
  }

  if (state.step === 'error') {
    await closeActiveXLogin();
    await sendPhoto(
      shot,
      `❌ [${p.name}] Login X gagal. Cek screenshot (nomor salah / terlalu banyak percobaan / akun terkunci).\nCoba lagi dengan /loginx ${p.name} +62...`
    );
    return;
  }

  session.step = 'text';
  resetXLoginTimer();
  await sendPhoto(
    shot,
    `ℹ️ [${p.name}] Halaman login X tidak dikenali otomatis. Cek screenshot di atas — balas teks yang diminta (OTP/username/dll) atau ketik /cancel.`
  );
}

async function startXPhoneLogin(p, rawIdentifier, opts = {}) {
  await closeActiveXLogin();
  const preferPassword = Boolean(opts.preferPassword);
  const raw = String(rawIdentifier || '').trim();
  const normalizedPhone = raw.replace(/[\s()-]+/g, '');
  const isPhone = /^\+?\d{8,16}$/.test(normalizedPhone);
  const isEmailOrUser = !isPhone && (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) || /^@?[a-zA-Z0-9_]{3,20}$/.test(raw));

  if (!isPhone && !isEmailOrUser) {
    activeXLogin = {
      profile: p.name,
      step: 'phone',
      preferPassword,
      switchedToPwd: false,
      context: null,
      page: null,
      dedicated: null,
      timer: null,
      attempts: 0,
    };
    resetXLoginTimer();
    await notify(
      `Kirim nomor HP (+62...), email, atau @username akun X untuk profil "${p.name}".\nContoh: +6281234567890  atau  user@gmail.com  atau  @username\n(atau ketik /cancel untuk batal)`
    );
    return;
  }

  const loginValue = isPhone ? normalizedPhone : raw.replace(/^@+/, '');
  const displayId = isPhone ? maskPhone(loginValue) : loginValue.includes('@') ? `${loginValue.slice(0, 3)}***@${loginValue.split('@')[1]}` : `@${loginValue}`;

  const cookies = loadProfileCookies(p);
  await notify(
    `⏳ [${p.name}] Membuka halaman login X untuk ${displayId}${preferPassword ? ' (mode kata sandi)' : ''}...`
  );

  let targetBrowser;
  let dedicated = null;
  if (cookies.proxy) {
    const executablePath = await ensureChromiumExecutable();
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
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9,id;q=0.8' },
  });

  const hwCores = p.name === 'default' ? 4 : randomBetween(4, 8);
  await context.addInitScript((cores) => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en', 'id'] });
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => cores });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => cores });
    window.chrome = { runtime: {}, loadTimes: () => ({}), csi: () => ({}) };
  }, hwCores);

  const page = await context.newPage();
  const session = {
    profile: p.name,
    context,
    page,
    dedicated,
    step: 'starting',
    preferPassword,
    switchedToPwd: false,
    timer: null,
    attempts: 0,
  };
  activeXLogin = session;
  resetXLoginTimer();

  try {
    await gotoXWithRetry(p, page, 'https://x.com/i/flow/login');
    await sleep(randomBetween(2600, 3800));

    if (isPhone) {
      // Handle X's new login UI: "See what's happening" -> click "Continue with phone" first!
      const phoneBtn = page
        .locator('button, [role="button"], a')
        .filter({ hasText: /continue with phone|sign in with phone|use phone|gunakan telepon|lanjutkan dengan telepon/i })
        .first();

      const deadline = Date.now() + 18000;
      while (Date.now() < deadline) {
        if (await phoneBtn.isVisible().catch(() => false)) {
          log('[X] Menekan tombol "Continue with phone"...', p.name);
          await phoneBtn.click({ timeout: 8000 }).catch(() => {});
          await sleep(randomBetween(2000, 3200));
          break;
        }
        const anyVisibleInput = await page
          .locator('input[type="tel"], input[autocomplete="username"], input[name="text"], input[placeholder*="phone" i]')
          .first()
          .isVisible()
          .catch(() => false);
        if (anyVisibleInput) break;
        await sleep(500);
      }

      await fillXPhoneNumberInput(page, loginValue);
    } else {
      // Email / username directly in "Email or username" field
      const idInput = page
        .locator(
          'input[autocomplete="username"], input[name="text"], input[placeholder*="email" i], input[placeholder*="username" i], input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="search"])'
        )
        .first();
      await idInput.waitFor({ state: 'visible', timeout: 20000 });
      await idInput.click({ timeout: 5000 }).catch(() => {});
      await idInput.fill(loginValue);
    }

    await sleep(randomBetween(500, 900));
    await clickXLoginSubmitButton(page);
    await sleep(randomBetween(3200, 4800));

    log(`[X] Mengirim ${displayId} ke halaman login X...`, p.name);
    await reportXLoginScreenState(session);
  } catch (err) {
    const shot = await captureSafeScreenshot(page);
    await closeActiveXLogin();
    await sendPhoto(shot, `❌ [${p.name}] Gagal membuka login X: ${err.message}`);
  }
}

async function handleXLoginStepInput(text, chatId, messageId) {
  const session = activeXLogin;
  if (!session) return;
  const p = profiles.get(session.profile);
  if (!p) {
    await closeActiveXLogin();
    await notify('Profil tidak ditemukan.');
    return;
  }

  if (session.step === 'otp') {
    const low = text.trim().toLowerCase();
    if (/^(sandi|password|pwd|kata sandi|pakai sandi|gunakan kata sandi|use password)$/.test(low)) {
      await switchActiveXLoginToPassword();
      return;
    }
    if (/^(resend|kirim ulang)$/.test(low)) {
      await resendActiveXLoginOtp();
      return;
    }
  }

  // Delete sensitive OTP / password message from Telegram chat immediately
  if ((session.step === 'otp' || session.step === 'password') && messageId) {
    await tgCall('deleteMessage', { chat_id: chatId, message_id: messageId }).catch(() => {});
  }

  if (session.step === 'phone') {
    await startXPhoneLogin(p, text, { preferPassword: session.preferPassword });
    return;
  }

  session.attempts += 1;
  if (session.attempts > 6) {
    await closeActiveXLogin();
    await notify(`⚠️ [${p.name}] Terlalu banyak langkah login X. Sesi ditutup — coba lagi dengan /loginx ${p.name}.`);
    return;
  }

  try {
    const page = session.page;
    const val = text.trim();

    if (session.step === 'otp') {
      const boxes = page.locator('input[maxlength="1"]:not([type="hidden"]):not([type="checkbox"])');
      const boxCount = await boxes.count().catch(() => 0);
      if (boxCount >= 4) {
        const firstBox = boxes.first();
        await firstBox.waitFor({ state: 'visible', timeout: 12000 });
        await firstBox.click({ timeout: 5000 }).catch(() => {});
        await page.keyboard.type(val, { delay: 120 });
      } else {
        const otpInput = page
          .locator('input[autocomplete="one-time-code"], input[data-testid="ocfEnterTextTextInput"], input[inputmode="numeric"], input[type="tel"], input[name="text"], input[type="text"], input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"])')
          .first();
        await otpInput.waitFor({ state: 'visible', timeout: 12000 });
        await otpInput.fill(val);
      }
    } else {
      const inputLoc =
        session.step === 'password'
          ? page.locator('input[name="password"], input[type="password"]').first()
          : page.locator('input[data-testid="ocfEnterTextTextInput"], input[inputmode="numeric"], input[type="tel"], input[name="text"], input[type="text"], input:not([type="hidden"]):not([type="password"]):not([type="checkbox"]):not([type="radio"])').first();

      await inputLoc.waitFor({ state: 'visible', timeout: 12000 });
      await inputLoc.fill(val);
    }

    await sleep(randomBetween(400, 800));
    await clickXLoginSubmitButton(page);
    await sleep(randomBetween(3200, 4800));

    await reportXLoginScreenState(session);
  } catch (err) {
    const shot = await captureSafeScreenshot(session.page);
    await closeActiveXLogin();
    await sendPhoto(shot, `❌ [${p.name}] Error saat mengirim ${session.step.toUpperCase()} ke X: ${err.message}`);
  }
}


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

const selectedProfiles = new Set();

function getOrderedProfiles() {
  return Array.from(profiles.values());
}

function getProfileIndex(profileName) {
  const list = getOrderedProfiles();
  const idx = list.findIndex((p) => p.name === profileName);
  return idx >= 0 ? idx + 1 : 0;
}

function findProfileByToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const idx = Number(raw);
    const list = getOrderedProfiles();
    if (idx >= 1 && idx <= list.length) return list[idx - 1];
    return null;
  }
  return profiles.get(sanitizeProfileName(raw)) || null;
}

function resolveProfileSelection(tokens) {
  const list = getOrderedProfiles();
  const found = [];
  const seen = new Set();
  const invalid = [];

  for (const rawToken of tokens || []) {
    const parts = String(rawToken || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      if (part.toLowerCase() === 'all' || part.toLowerCase() === 'semua') {
        for (const p of list) {
          if (!seen.has(p.name)) {
            seen.add(p.name);
            found.push(p);
          }
        }
        continue;
      }
      const rangeMatch = part.match(/^(\d+)-(\d+)$/);
      if (rangeMatch) {
        const a = Number(rangeMatch[1]);
        const b = Number(rangeMatch[2]);
        const start = Math.min(a, b);
        const end = Math.max(a, b);
        let anyInRange = false;
        for (let i = start; i <= end; i++) {
          const p = list[i - 1];
          if (p) {
            anyInRange = true;
            if (!seen.has(p.name)) {
              seen.add(p.name);
              found.push(p);
            }
          }
        }
        if (!anyInRange) invalid.push(part);
        continue;
      }
      const p = findProfileByToken(part);
      if (p) {
        if (!seen.has(p.name)) {
          seen.add(p.name);
          found.push(p);
        }
      } else {
        invalid.push(part);
      }
    }
  }

  return { selected: found, invalid };
}

function syncSelectedWithExisting() {
  for (const name of Array.from(selectedProfiles)) {
    if (!profiles.has(name)) selectedProfiles.delete(name);
  }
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

  const list = getOrderedProfiles();
  if (list.length === 0) {
    lines.push('Belum ada profil. Tambah dengan /addprofile akun1');
  } else {
    list.forEach((p, i) => {
      const icon = p.state.autoRunning ? '🟢' : '⏸';
      const px = maskProxy(readTrimmedFile(p.proxyFile));
      const pxShort = px === 'Direct (IP VPS)' ? 'Direct' : 'Proxy';
      const surfBadge = p.surfActive ? ' 🌐' : '';
      lines.push(
        `${i + 1}. ${icon} ${getPlatformBadge(p)} ${p.name} [${pxShort}]${surfBadge} — ${p.currentTaskLabel} | ✅${p.state.stats.completed} $${p.state.stats.earnedUsd.toFixed(4)}`
      );
    });
  }
  return lines.join('\n');
}

function getMainKeyboard() {
  const t = getTotals();
  return {
    inline_keyboard: [
      [
        { text: '🎯 Pilih Akun', callback_data: 'cmd:pick' },
        { text: '⏸ Stop Semua', callback_data: 'cmd:stopall' },
      ],
      [
        { text: '📊 Status', callback_data: 'cmd:status' },
        { text: `👥 Profil (${t.total})`, callback_data: 'cmd:profiles' },
      ],
      [
        { text: '🌐 Surf Web', callback_data: 'cmd:surfmenu' },
        { text: '🗑 Hapus Profil', callback_data: 'cmd:delmenu' },
      ],
      [
        { text: '💰 Cek Saldo', callback_data: 'cmd:balanceall' },
        { text: '💸 Withdraw Semua', callback_data: 'cmd:wdall' },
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
  const list = getOrderedProfiles();
  list.forEach((p, i) => {
    rows.push([
      {
        text: `${p.state.autoRunning ? '⏸' : '▶️'} ${i + 1}. ${getPlatformBadge(p)} ${p.name}`,
        callback_data: p.state.autoRunning ? `pstop:${p.name}` : `prun:${p.name}`,
      },
      { text: '📸', callback_data: `pscreen:${p.name}` },
      { text: '💰', callback_data: `pbal:${p.name}` },
      { text: '💸', callback_data: `pwd:${p.name}` },
    ]);
  });
  rows.push([
    { text: '🎯 Pilih Akun', callback_data: 'cmd:pick' },
    { text: '🗑 Hapus Profil', callback_data: 'cmd:delmenu' },
  ]);
  rows.push([{ text: '⬅️ Kembali ke Menu', callback_data: 'cmd:status' }]);
  return { inline_keyboard: rows };
}

function buildPickerView() {
  syncSelectedWithExisting();
  const list = getOrderedProfiles();
  const lines = [
    '🎯 MODE PILIH AKUN (1, 2, 3, 4+)',
    'Centang akun yang ingin dijalankan, lalu tekan tombol di bawah:',
    '',
  ];
  if (list.length === 0) {
    lines.push('Belum ada profil. Tambah dulu dengan /addprofile nama atau /addvboost nama');
  } else {
    list.forEach((p, i) => {
      const checked = selectedProfiles.has(p.name);
      const c = loadProfileCookies(p);
      const ready = isProfileCookieReady(p, c) ? 'Cookie OK' : 'Cookie Belum';
      lines.push(
        `${checked ? '☑️' : '⬜'} ${i + 1}. ${getPlatformBadge(p)} ${p.name} — ${p.state.autoRunning ? 'AKTIF' : 'JEDA'} | ${ready}`
      );
    });
  }
  lines.push('', `Terpilih: ${selectedProfiles.size}/${list.length}`, 'Cepat via teks: /run 1 3  atau  /run 1,2,4');

  const rows = [];
  for (let i = 0; i < list.length; i += 2) {
    const row = [];
    for (let j = i; j < Math.min(i + 2, list.length); j++) {
      const p = list[j];
      const checked = selectedProfiles.has(p.name);
      row.push({
        text: `${checked ? '☑️' : '⬜'} ${j + 1}. ${getPlatformBadge(p)} ${p.name}`,
        callback_data: `picktoggle:${p.name}`,
      });
    }
    rows.push(row);
  }
  if (list.length > 0) {
    rows.push([
      { text: `▶️ Start Terpilih (${selectedProfiles.size})`, callback_data: 'pickrun' },
      { text: '🔄 Hanya Terpilih', callback_data: 'pickonly' },
    ]);
    rows.push([
      { text: '✅ Pilih Semua', callback_data: 'pickall' },
      { text: '⬜ Reset Pilihan', callback_data: 'picknone' },
    ]);
  }
  rows.push([{ text: '⬅️ Kembali ke Menu', callback_data: 'cmd:status' }]);

  return { text: lines.join('\n'), markup: { inline_keyboard: rows } };
}

function buildDeleteMenuView() {
  const list = getOrderedProfiles();
  const lines = [
    '🗑 MODE HAPUS PROFIL',
    'Pilih profil yang ingin dihapus (ada konfirmasi sebelum terhapus permanen):',
    '',
  ];
  if (list.length === 0) {
    lines.push('Tidak ada profil tersisa.');
  } else {
    list.forEach((p, i) => {
      const c = loadProfileCookies(p);
      const ready = isProfileCookieReady(p, c) ? 'Cookie OK' : 'Cookie Belum';
      lines.push(`${i + 1}. ${getPlatformBadge(p)} ${p.name} — ${p.state.autoRunning ? 'AKTIF' : 'JEDA'} | ${ready}`);
    });
  }
  lines.push('', 'Cepat via teks: /delprofile 2  atau  /delprofile akun2');

  const rows = [];
  list.forEach((p, i) => {
    rows.push([
      {
        text: `🗑 Hapus ${i + 1}. ${getPlatformBadge(p)} ${p.name} (${p.state.autoRunning ? 'AKTIF' : 'JEDA'})`,
        callback_data: `pdelask:${p.name}`,
      },
    ]);
  });
  rows.push([
    { text: '👥 Daftar Profil', callback_data: 'cmd:profiles' },
    { text: '⬅️ Menu Utama', callback_data: 'cmd:status' },
  ]);

  return { text: lines.join('\n'), markup: { inline_keyboard: rows } };
}

function buildSurfMenuView() {
  const list = getOrderedProfiles();
  const lines = [
    `🌐 MODE WEB SURFING (${PR_TOOLS_URL})`,
    'Buka & jaga sesi surfing PR.Social per profil (terpisah dari Follow IG):',
    '',
  ];
  if (list.length === 0) {
    lines.push('Belum ada profil. Tambah dulu dengan /addprofile nama');
  } else {
    list.forEach((p, i) => {
      const icon = p.surfActive ? '🟢' : '⏹';
      const detail = p.surfActive
        ? `${p.surfStatus} | Tab: ${p.surfTabsVisited}`
        : 'OFF';
      lines.push(`${i + 1}. ${icon} ${p.name} — ${detail}`);
    });
  }
  lines.push('', 'Cepat via teks: /surf 1  atau  /surf 1 2  atau  /surfstop all');

  const rows = [];
  list.forEach((p, i) => {
    rows.push([
      {
        text: p.surfActive ? `⏹ Stop ${i + 1}. ${p.name}` : `🌐 Start ${i + 1}. ${p.name}`,
        callback_data: p.surfActive ? `surfstop:${p.name}` : `surfstart:${p.name}`,
      },
      { text: '📸', callback_data: `surfshot:${p.name}` },
    ]);
  });
  if (list.some((p) => p.surfActive)) {
    rows.push([{ text: '⏹ Stop Semua Surf', callback_data: 'cmd:surfstopall' }]);
  }
  rows.push([{ text: '⬅️ Kembali ke Menu', callback_data: 'cmd:status' }]);

  return { text: lines.join('\n'), markup: { inline_keyboard: rows } };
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

async function editOrNotify(chatId, messageId, text, customMarkup = null) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return;
  if (messageId) {
    const res = await tgCall('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: String(text).slice(0, 3900),
      reply_markup: customMarkup || undefined,
    });
    if (res?.ok) return;
    if (res?.description && /message is not modified/i.test(res.description)) return;
  }
  await notify(text, false, customMarkup);
}

async function sendPhoto(jpegBuffer, caption, withMenu = false, customMarkup = null) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID || !jpegBuffer) {
    if (caption) await notify(caption, withMenu, customMarkup);
    return;
  }
  try {
    const form = new FormData();
    form.append('chat_id', TELEGRAM_CHAT_ID);
    form.append('caption', String(caption || '').slice(0, 1000));
    if (customMarkup) {
      form.append('reply_markup', JSON.stringify(customMarkup));
    } else if (withMenu) {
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
      if (!res.ok) await notify(caption, withMenu, customMarkup);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    await notify(caption, withMenu, customMarkup);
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
  if (getProfilePlatform(p) === 'vboost') {
    let igText = 'BELUM';
    if (cookies.igHeader) {
      const igOnly = await verifyLogins({ ...cookies, prHeader: '' });
      igText = igOnly.igOk ? `OK (@${igOnly.igUsername})` : 'GAGAL';
    }
    let vbText = cookies.vbList.length > 0 ? 'Cookie ada' : 'BELUM';
    let stats = { mainBalance: null, adBalance: null, followCount: null, inProgressCount: 0 };
    if (cookies.vbList.length > 0) {
      try {
        const page = await getOrCreateVboostPage(p, cookies);
        await page.goto(VBOOST_SOCIAL_URL, { waitUntil: 'domcontentloaded', timeout: 35000 });
        await sleep(2500);
        let body = await page.locator('body').innerText().catch(() => '');
        if (isVboostLoginRedirect(page.url(), body)) {
          vbText = 'EXPIRED / perlu login';
        } else {
          await openVboostInstagramTasksPage(page, p);
          body = await page.locator('body').innerText().catch(() => '');
          vbText = 'OK (Login aktif)';
          stats = parseVboostStats(body);
        }
      } catch (err) {
        vbText = `Error: ${err.message}`;
      }
    }
    const lines = [
      `[${p.name}] [VB] CEK AKUN VBOOST.IO`,
      `VBoost.io: ${vbText}`,
      `Saldo Main: ${stats.mainBalance != null ? `$${stats.mainBalance}` : '-'} | Ad: ${stats.adBalance != null ? `$${stats.adBalance}` : '$0.00'}`,
      `Antrean Follow: ${stats.followCount != null ? stats.followCount : '-'}${stats.inProgressCount > 0 ? ` | In progress: ${stats.inProgressCount}` : ''}`,
      `Instagram (terpisah): ${igText}`,
      `Selesai sesi: ${p.state.stats.completed} ($${p.state.stats.earnedUsd.toFixed(4)}) | Jaringan: ${maskProxy(cookies.proxyRaw)}`,
    ];
    return lines.join('\n');
  }

  const check = await verifyLogins(cookies);
  let taskCountText = '-';
  let xQueueText = '-';
  const xMode = getProfileXMode(p);
  if (check.prOk) {
    try {
      const q = await fetchPrTasks(cookies.prHeader, {
        includeIg: cookies.igList.length > 0,
        includeX: isProfileXEnabled(p, cookies),
        xMode,
      });
      taskCountText = String(q.igTasks.length);
      if (isProfileXEnabled(p, cookies)) {
        xQueueText = `Follow ${q.xFollowTasks.length} / Like ${q.xLikeTasks.length}`;
      }
    } catch {
      taskCountText = 'error';
      xQueueText = 'error';
    }
  }
  const wdMin = Number(p.state.autoWithdrawMin || 0);
  const lines = [
    `[${p.name}] ${getPlatformBadge(p)} CEK AKUN & SALDO`,
    `PR.Social: ${check.prOk ? `OK (@${check.prUser})` : 'GAGAL'}`,
    `Saldo: ${check.prBalance != null ? `$${check.prBalance}` : '-'} (Min WD: $${WITHDRAW_MIN_USD.toFixed(2)})`,
    `Wallet BEP20: ${maskWallet(cookies.walletRaw)}${wdMin >= WITHDRAW_MIN_USD ? ` | Reminder: $${wdMin.toFixed(2)}` : ''}`,
    `WD Terakhir: ${p.state.stats.lastWithdrawAt || '-'}`,
    `Instagram: ${cookies.igList.length > 0 ? (check.igOk ? `OK (@${check.igUsername})` : 'GAGAL') : 'Belum diisi'}`,
    `X (Twitter): ${cookies.xList.length > 0 ? (check.xOk ? `OK (@${check.xUsername})` : 'GAGAL') : 'Belum diisi (/setx)'} | Mode: ${xMode.toUpperCase()}`,
    `Antrean IG Follow: ${taskCountText} | Antrean X: ${xQueueText}`,
    `Jaringan: ${maskProxy(cookies.proxyRaw)}`,
  ];
  if (check.errors.length > 0) {
    lines.push(`Catatan: ${check.errors.join(' | ')}`);
  }
  return lines.join('\n');
}

function getProfileOrFirst(name) {
  if (name) return findProfileByToken(name);
  return profiles.get('default') || Array.from(profiles.values())[0] || null;
}

async function deleteProfileSafe(name) {
  const p = profiles.get(name);
  if (!p) return { ok: false, message: `Profil "${name}" tidak ditemukan.` };
  await closePendingWithdrawsForProfile(p.name);
  await stopProfileSurfing(p, true);
  p.state.autoRunning = false;
  p.stopRequested = true;
  await closeProfileContext(p);
  selectedProfiles.delete(p.name);
  profiles.delete(p.name);
  try {
    fs.rmSync(p.dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
  log(`Profil "${p.name}" dihapus permanen.`);
  return { ok: true, message: `🗑 Profil "${p.name}" berhasil dihapus.` };
}

async function handleAction(actionKey, chatId, messageId = null) {
  if (String(chatId) !== TELEGRAM_CHAT_ID) return;

  if (actionKey === 'xlogin:usepwd') {
    await switchActiveXLoginToPassword();
    return;
  }
  if (actionKey === 'xlogin:resend') {
    await resendActiveXLoginOtp();
    return;
  }
  if (actionKey === 'xlogin:cancel') {
    await closeActiveXLogin();
    await notify('Login X dibatalkan.');
    return;
  }

  if (actionKey === 'cmd:pick') {
    selectedProfiles.clear();
    for (const p of profiles.values()) {
      if (p.state.autoRunning) selectedProfiles.add(p.name);
    }
    const view = buildPickerView();
    await notify(view.text, false, view.markup);
    return;
  }

  if (actionKey === 'pickall') {
    selectedProfiles.clear();
    for (const p of profiles.values()) selectedProfiles.add(p.name);
    const view = buildPickerView();
    await editOrNotify(chatId, messageId, view.text, view.markup);
    return;
  }

  if (actionKey === 'picknone') {
    selectedProfiles.clear();
    const view = buildPickerView();
    await editOrNotify(chatId, messageId, view.text, view.markup);
    return;
  }

  if (actionKey === 'pickrun' || actionKey === 'pickonly') {
    syncSelectedWithExisting();
    if (selectedProfiles.size === 0) {
      await notify('Pilih minimal 1 akun dulu (centang nomor 1, 2, 3, 4+) sebelum menjalankan.');
      return;
    }
    const started = [];
    const paused = [];
    for (const p of getOrderedProfiles()) {
      if (selectedProfiles.has(p.name)) {
        p.state.autoRunning = true;
        p.stopRequested = false;
        p.consecutiveActionBlocked = 0;
        saveProfileState(p);
        ensureProfileLoop(p);
        started.push(`${getProfileIndex(p.name)}. ${p.name}`);
      } else if (actionKey === 'pickonly' && p.state.autoRunning) {
        p.state.autoRunning = false;
        p.stopRequested = true;
        p.currentTaskLabel = 'Dijeda';
        saveProfileState(p);
        await closeProfileContext(p);
        paused.push(`${getProfileIndex(p.name)}. ${p.name}`);
      }
    }
    const lines = [`▶️ Akun terpilih DIAKTIFKAN:\n${started.join(', ')}`];
    if (paused.length > 0) lines.push(`\n⏸ Akun lain DIJEDA:\n${paused.join(', ')}`);
    await notify(lines.join('\n'), true);
    return;
  }

  if (actionKey === 'cmd:delmenu') {
    const view = buildDeleteMenuView();
    await editOrNotify(chatId, messageId, view.text, view.markup);
    return;
  }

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
    const list = getOrderedProfiles();
    if (list.length === 0) {
      lines.push('Belum ada profil.');
    } else {
      list.forEach((p, i) => {
        const c = loadProfileCookies(p);
        const ready = isProfileCookieReady(p, c) ? 'Cookie OK' : 'Cookie Belum';
        lines.push(
          `${i + 1}. ${getPlatformBadge(p)} ${p.name}: ${p.state.autoRunning ? 'AKTIF' : 'JEDA'} | ${ready} | ${maskProxy(c.proxyRaw)}`
        );
      });
    }
    lines.push('', 'Tambah PR: /addprofile akun2', 'Tambah VBoost: /addvboost vb1', 'Pilih jalan: /pick atau /run 1 3');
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

  if (actionKey === 'cmd:wdall') {
    const list = Array.from(profiles.values()).filter((p) => getProfilePlatform(p) === 'pr');
    if (list.length === 0) {
      await notify('Belum ada profil PR.Social untuk Withdraw.');
      return;
    }
    for (const p of list) {
      await prepareProfileWithdraw(p, null);
    }
    return;
  }

  if (actionKey === 'cmd:surfmenu') {
    const view = buildSurfMenuView();
    await editOrNotify(chatId, messageId, view.text, view.markup);
    return;
  }

  if (actionKey === 'cmd:surfstopall') {
    await stopAllSurfing();
    const view = buildSurfMenuView();
    await editOrNotify(chatId, messageId, `⏹ Semua sesi Web Surfing dihentikan.\n\n${view.text}`, view.markup);
    return;
  }

  if (actionKey === 'cmd:recycle') {
    await cleanupAllPendingWithdraws();
    await stopAllSurfing();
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
  if (prefix === 'wdok') {
    await confirmProfileWithdraw(pName);
    return;
  }
  if (prefix === 'wdcancel') {
    await cancelProfileWithdraw(pName);
    return;
  }
  if (prefix === 'picktoggle') {
    if (!profiles.has(pName)) return;
    if (selectedProfiles.has(pName)) selectedProfiles.delete(pName);
    else selectedProfiles.add(pName);
    const view = buildPickerView();
    await editOrNotify(chatId, messageId, view.text, view.markup);
    return;
  }
  if (prefix === 'pdelask') {
    const p = profiles.get(pName);
    if (!p) {
      await notify('Profil tidak ditemukan.');
      return;
    }
    const idx = getProfileIndex(p.name);
    const confirmText = [
      `⚠️ KONFIRMASI HAPUS PROFIL`,
      `Profil: ${idx}. ${p.name}`,
      `Status: ${p.state.autoRunning ? 'AKTIF (akan dihentikan dulu)' : 'JEDA'}`,
      ``,
      `Cookies, wallet pengaman, dan riwayat profil ini akan dihapus permanen. Yakin lanjut?`,
    ].join('\n');
    await editOrNotify(chatId, messageId, confirmText, {
      inline_keyboard: [
        [
          { text: `⚠️ Ya, Hapus ${p.name}`, callback_data: `pdelconfirm:${p.name}` },
          { text: '❌ Batal', callback_data: 'cmd:delmenu' },
        ],
      ],
    });
    return;
  }
  if (prefix === 'pdelconfirm') {
    const res = await deleteProfileSafe(pName);
    const view = buildDeleteMenuView();
    await editOrNotify(chatId, messageId, `${res.message}\n\n${view.text}`, view.markup);
    return;
  }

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
  } else if (prefix === 'pwd') {
    await prepareProfileWithdraw(p, null);
  } else if (prefix === 'surfstart') {
    await startProfileSurfing(p);
  } else if (prefix === 'surfstop') {
    await stopProfileSurfing(p, false);
    const view = buildSurfMenuView();
    await editOrNotify(chatId, messageId, `⏹ Surfing [${p.name}] dihentikan.\n\n${view.text}`, view.markup);
  } else if (prefix === 'surfshot') {
    const shot = await captureSafeScreenshot(p.surfPage);
    if (!shot) await notify(`[${p.name}] Belum ada layar Web Surfing aktif. Mulai lewat /surf ${p.name}`);
    else {
      await sendPhoto(
        shot,
        `Screenshot Surfing [${p.name}] (${nowTimeStr()})${p.surfCode ? ` | Kode: ${p.surfCode}` : ''} | Tab: ${p.surfTabsVisited}`,
        false,
        {
          inline_keyboard: [
            [
              { text: '📸 Refresh', callback_data: `surfshot:${p.name}` },
              { text: '⏹ Stop Surf', callback_data: `surfstop:${p.name}` },
            ],
          ],
        }
      );
    }
  }
}

async function handleTelegramUpdate(update) {
  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message?.chat?.id ?? cb.from?.id;
    const messageId = cb.message?.message_id ?? null;
    if (String(chatId) !== TELEGRAM_CHAT_ID) return;
    await tgCall('answerCallbackQuery', { callback_query_id: cb.id });
    await handleAction(cb.data, chatId, messageId);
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
          const target =
            awaitingInput.type === 'pr'
              ? p.prFile
              : awaitingInput.type === 'vb'
              ? p.vbFile
              : awaitingInput.type === 'x'
              ? p.xFile
              : p.igFile;
          writeSecureFile(target, content.trim());
          if (awaitingInput.type === 'ig' || awaitingInput.type === 'vb' || awaitingInput.type === 'x') {
            p.xPausedUntil = 0;
            await closeProfileContext(p);
          }
          const lbl =
            awaitingInput.type === 'pr'
              ? 'PR.Social'
              : awaitingInput.type === 'vb'
              ? 'VBoost.io'
              : awaitingInput.type === 'x'
              ? 'X (Twitter)'
              : 'Instagram';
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
      } else if (def && (fname.includes('vb') || fname.includes('vboost'))) {
        writeSecureFile(def.vbFile, content.trim());
        await closeProfileContext(def);
        await notify(`cookies-vboost.json tersimpan ke profil "${def.name}".`, true);
      } else if (def && (fname.includes('twitter') || /(?:^|[-_.])x(?:[-_.]|$)/.test(fname))) {
        writeSecureFile(def.xFile, content.trim());
        def.xPausedUntil = 0;
        await closeProfileContext(def);
        await notify(`cookies-x.json tersimpan ke profil "${def.name}".`, true);
      } else if (def && (fname.includes('ig') || fname.includes('instagram'))) {
        writeSecureFile(def.igFile, content.trim());
        await closeProfileContext(def);
        await notify(`cookies-instagram.json tersimpan ke profil "${def.name}".`, true);
      } else {
        await notify('Kirim /setpr <nama>, /setvb <nama>, /setig <nama>, atau /setx <nama> dulu sebelum mengirim file cookie.');
      }
    } catch (err) {
      await notify(`Gagal menyimpan file cookie: ${err.message}`);
    }
    return;
  }

  const text = String(msg.text || '').trim();
  if (!text) return;

  // Handle interactive X (Twitter) phone + OTP login reply
  if (activeXLogin && !text.startsWith('/')) {
    await handleXLoginStepInput(text, chatId, msg.message_id);
    return;
  }

  // Handle pasted cookie JSON
  if (awaitingInput && !text.startsWith('/')) {
    const p = profiles.get(awaitingInput.profile);
    if (!p) {
      awaitingInput = null;
      await notify('Profil tidak ditemukan.');
      return;
    }
    try {
      const allowedDomains =
        awaitingInput.type === 'pr'
          ? ['pr.social']
          : awaitingInput.type === 'vb'
          ? ['vboost.io', 'vboost.ru']
          : awaitingInput.type === 'x'
          ? ['x.com', 'twitter.com']
          : ['instagram.com'];
      parseCookieHeader(text, allowedDomains);
      const target =
        awaitingInput.type === 'pr'
          ? p.prFile
          : awaitingInput.type === 'vb'
          ? p.vbFile
          : awaitingInput.type === 'x'
          ? p.xFile
          : p.igFile;
      writeSecureFile(target, text);
      if (awaitingInput.type === 'ig' || awaitingInput.type === 'vb' || awaitingInput.type === 'x') {
        p.xPausedUntil = 0;
        await closeProfileContext(p);
      }
      const lbl =
        awaitingInput.type === 'pr'
          ? 'PR.Social'
          : awaitingInput.type === 'vb'
          ? 'VBoost.io'
          : awaitingInput.type === 'x'
          ? 'X (Twitter)'
          : 'Instagram';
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
    case '/addvboost':
    case '/addvb': {
      const name = sanitizeProfileName(args[0]);
      if (!name) {
        await notify('Gunakan: /addvboost vb1 (huruf kecil/angka/_/-)');
        break;
      }
      if (profiles.has(name)) {
        await notify(`Profil "${name}" sudah ada.`);
        break;
      }
      const p = createProfileRunner(name, { platform: 'vboost' });
      p.state.autoRunning = false;
      saveProfileState(p);
      ensureProfileLoop(p);
      await notify(
        [
          `Profil VBoost.io baru "${name}" berhasil dibuat! (profil & akun IG terpisah)`,
          `Langkah selanjutnya:`,
          `1. /setvb ${name}  (kirim cookies vboost.io)`,
          `2. /setig ${name}  (kirim cookies akun IG khusus VBoost)`,
          `3. (Opsional) /setproxy ${name} http://user:pass@ip:port`,
          `4. /check ${name}  lalu  /run ${name}`,
        ].join('\n'),
        false,
        getProfilesKeyboard()
      );
      break;
    }
    case '/addprofile':
    case '/addakun': {
      const name = sanitizeProfileName(args[0]);
      const platArg = String(args[1] || 'pr').toLowerCase();
      const platform = platArg === 'vboost' || platArg === 'vb' ? 'vboost' : 'pr';
      if (!name) {
        await notify('Gunakan: /addprofile akun2  atau  /addprofile vb1 vboost');
        break;
      }
      if (profiles.has(name)) {
        await notify(`Profil "${name}" sudah ada.`);
        break;
      }
      const p = createProfileRunner(name, { platform });
      p.state.autoRunning = false;
      saveProfileState(p);
      ensureProfileLoop(p);
      const step1 = platform === 'vboost' ? `1. /setvb ${name}` : `1. /setpr ${name}`;
      await notify(
        [
          `Profil browser baru ${getPlatformBadge(p)} "${name}" berhasil dibuat!`,
          `Langkah selanjutnya:`,
          step1,
          `2. /setig ${name}`,
          `3. (Opsional) /setproxy ${name} http://user:pass@ip:port`,
          `4. /run ${name}`,
        ].join('\n'),
        false,
        getProfilesKeyboard()
      );
      break;
    }
    case '/setplatform': {
      const p = findProfileByToken(args[0]);
      const platArg = String(args[1] || '').toLowerCase();
      if (!p || !/^(pr|prsocial|vb|vboost)$/.test(platArg)) {
        await notify('Gunakan: /setplatform <nomor/nama> pr  atau  /setplatform <nomor/nama> vboost');
        break;
      }
      const nextPlat = platArg === 'vb' || platArg === 'vboost' ? 'vboost' : 'pr';
      p.state.autoRunning = false;
      p.stopRequested = true;
      p.state.platform = nextPlat;
      saveProfileState(p);
      await closeProfileContext(p);
      await notify(
        `Platform profil "${p.name}" diubah ke ${getPlatformBadge(p)} (${nextPlat === 'vboost' ? 'vboost.io' : 'pr.social'}).`,
        false,
        getProfilesKeyboard()
      );
      break;
    }
    case '/pick':
    case '/pilih':
    case '/select': {
      if (args.length > 0) {
        const { selected, invalid } = resolveProfileSelection(args);
        if (selected.length === 0) {
          await notify(`Nomor/nama profil tidak ditemukan: ${invalid.join(', ')}. Cek /profiles.`);
          break;
        }
        selectedProfiles.clear();
        for (const p of selected) selectedProfiles.add(p.name);
        const view = buildPickerView();
        await notify(
          invalid.length > 0 ? `Catatan: tidak ditemukan (${invalid.join(', ')}).\n\n${view.text}` : view.text,
          false,
          view.markup
        );
        break;
      }
      await handleAction('cmd:pick', chatId);
      break;
    }
    case '/delprofile':
    case '/delakun':
    case '/hapus': {
      if (!args[0]) {
        await handleAction('cmd:delmenu', chatId);
        break;
      }
      const p = findProfileByToken(args[0]);
      if (!p) {
        await notify(`Profil "${args[0]}" tidak ditemukan. Cek /profiles atau ketik /hapus untuk pilih.`);
        break;
      }
      await handleAction(`pdelask:${p.name}`, chatId);
      break;
    }
    case '/run': {
      if (args.length === 0) {
        await handleAction('cmd:pick', chatId);
        break;
      }
      const { selected, invalid } = resolveProfileSelection(args);
      if (selected.length === 0) {
        await notify(`Profil tidak ditemukan: ${invalid.join(', ')}. Cek /profiles atau gunakan /pick.`);
        break;
      }
      const startedLabels = [];
      for (const p of selected) {
        p.state.autoRunning = true;
        p.stopRequested = false;
        p.consecutiveActionBlocked = 0;
        saveProfileState(p);
        ensureProfileLoop(p);
        startedLabels.push(`${getProfileIndex(p.name)}. ${p.name}`);
      }
      const msg = [
        `▶️ Menjalankan ${selected.length} akun terpilih: ${startedLabels.join(', ')}`,
        invalid.length > 0 ? `⚠️ Tidak ditemukan: ${invalid.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      await notify(msg, false, getProfilesKeyboard());
      break;
    }
    case '/stop':
    case '/pause': {
      if (args.length === 0) {
        await handleAction('cmd:stopall', chatId);
        break;
      }
      const { selected, invalid } = resolveProfileSelection(args);
      if (selected.length === 0) {
        await notify(`Profil tidak ditemukan: ${invalid.join(', ')}. Cek /profiles.`);
        break;
      }
      const stoppedLabels = [];
      for (const p of selected) {
        p.state.autoRunning = false;
        p.stopRequested = true;
        p.currentTaskLabel = 'Dijeda';
        saveProfileState(p);
        await closeProfileContext(p);
        stoppedLabels.push(`${getProfileIndex(p.name)}. ${p.name}`);
      }
      const msg = [
        `⏸ Dijeda: ${stoppedLabels.join(', ')}`,
        invalid.length > 0 ? `⚠️ Tidak ditemukan: ${invalid.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      await notify(msg, false, getProfilesKeyboard());
      break;
    }
    case '/setpr':
    case '/setvb':
    case '/setig':
    case '/setx': {
      const p = getProfileOrFirst(args[0]);
      if (!p) {
        await notify(`Profil "${args[0] || ''}" tidak ditemukan. Buat dulu dengan /addprofile nama atau /addvboost vb1`);
        break;
      }
      if (cmd === '/setx' && getProfilePlatform(p) === 'vboost') {
        await notify(`Profil "${p.name}" adalah [VB] (VBoost). Tugas X (Twitter) saat ini khusus profil [PR] PR.Social.`);
        break;
      }
      const type = cmd === '/setpr' ? 'pr' : cmd === '/setvb' ? 'vb' : cmd === '/setx' ? 'x' : 'ig';
      awaitingInput = { type, profile: p.name };
      const fileName =
        type === 'pr'
          ? 'cookies-pr.json'
          : type === 'vb'
          ? 'cookies-vboost.json'
          : type === 'x'
          ? 'cookies-x.json'
          : 'cookies-instagram.json';
      const extraHint =
        type === 'x' ? `\n\nAtau login pakai nomor HP + OTP:\n/loginx ${p.name} +6281234567890` : '';
      await notify(
        `Kirim JSON array atau file ${fileName} untuk profil ${getPlatformBadge(p)} "${p.name}" sekarang (atau /cancel).${extraHint}`
      );
      break;
    }
    case '/loginx':
    case '/loginxp': {
      const p = getProfileOrFirst(args[0]);
      if (!p) {
        await notify(`Profil "${args[0] || ''}" tidak ditemukan. Buat dulu dengan /addprofile nama`);
        break;
      }
      if (getProfilePlatform(p) === 'vboost') {
        await notify(`Profil "${p.name}" adalah [VB] (VBoost). Login X khusus profil [PR] PR.Social.`);
        break;
      }
      awaitingInput = null;
      const preferPassword = cmd === '/loginxp';
      await startXPhoneLogin(p, args.slice(1).join(''), { preferPassword });
      break;
    }
    case '/xmode': {
      const p = findProfileByToken(args[0]);
      const mode = String(args[1] || '').toLowerCase();
      if (!p || !/^(all|follow|off)$/.test(mode)) {
        await notify('Gunakan: /xmode <nomor/nama> all|follow|off\n- all: Follow + Like X\n- follow: Follow X saja\n- off: Nonaktifkan X');
        break;
      }
      p.state.xMode = mode;
      p.xPausedUntil = 0;
      saveProfileState(p);
      await notify(
        `Mode X (Twitter) profil "${p.name}" diubah ke: ${mode.toUpperCase()}${mode === 'all' ? ' (Follow + Like)' : mode === 'follow' ? ' (Follow saja)' : ' (Nonaktif)'}`,
        true
      );
      break;
    }
    case '/setproxy': {
      const val = (args[1] || '').trim();
      const p = findProfileByToken(args[0]);
      if (!p || !val) {
        await notify('Gunakan: /setproxy <nomor/nama> http://user:pass@ip:port  atau  /setproxy <nomor/nama> off');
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
      const p = findProfileByToken(args[0]);
      if (!p) {
        await notify(`Profil "${args[0]}" tidak ditemukan.`);
        break;
      }
      await notify(await sendProfileBalance(p), true);
      break;
    }
    case '/withdraw':
    case '/wd': {
      if (!args[0] || args[0].toLowerCase() === 'all') {
        await handleAction('cmd:wdall', chatId);
        break;
      }
      const p = findProfileByToken(args[0]);
      if (!p) {
        await notify(`Profil "${args[0]}" tidak ditemukan. Cek /profiles.`);
        break;
      }
      await prepareProfileWithdraw(p, args[1] || null);
      break;
    }
    case '/setwallet': {
      const val = (args[1] || '').trim();
      const p = findProfileByToken(args[0]);
      if (!p || !val) {
        await notify('Gunakan: /setwallet <nomor/nama> 0xAlamatBEP20Anda  atau  /setwallet <nomor/nama> off');
        break;
      }
      if (val.toLowerCase() === 'off' || val.toLowerCase() === 'clear') {
        if (fs.existsSync(p.walletFile)) fs.unlinkSync(p.walletFile);
        await notify(`Wallet pengaman profil "${p.name}" dihapus (akan mengikuti alamat tersimpan di PR.Social).`, true);
        break;
      }
      if (!isValidBep20Address(val)) {
        await notify('Format alamat BEP20 tidak valid. Harus diawali 0x diikuti 40 karakter hex.');
        break;
      }
      writeSecureFile(p.walletFile, val);
      await notify(`Wallet BEP20 profil "${p.name}" tersimpan: ${maskWallet(val)} (verifikasi otomatis aktif saat withdraw).`, true);
      break;
    }
    case '/autowd': {
      const val = (args[1] || '').trim().toLowerCase();
      const p = findProfileByToken(args[0]);
      if (!p || !val) {
        await notify('Gunakan: /autowd <nomor/nama> 0.50  (reminder Telegram saat saldo ≥ $0.50)  atau  /autowd <nomor/nama> off');
        break;
      }
      if (val === 'off' || val === '0') {
        p.state.autoWithdrawMin = 0;
        p.wdAlertBalance = 0;
        saveProfileState(p);
        await notify(`Reminder withdraw profil "${p.name}" dimatikan.`, true);
        break;
      }
      const num = Number(val.replace(',', '.').replace('$', ''));
      if (!Number.isFinite(num) || num < WITHDRAW_MIN_USD) {
        await notify(`Nominal tidak valid. Minimal $${WITHDRAW_MIN_USD.toFixed(2)}.`);
        break;
      }
      p.state.autoWithdrawMin = floorTwoDecimals(num);
      p.wdAlertBalance = 0;
      p.lastWdCheckAt = 0;
      saveProfileState(p);
      await notify(
        `Reminder withdraw profil "${p.name}" diset ke ≥ $${p.state.autoWithdrawMin.toFixed(2)} (kirim tombol 1-tap konfirmasi, tidak pernah tarik tanpa persetujuan Anda).`,
        true
      );
      break;
    }
    case '/surf':
    case '/surfing': {
      if (args.length === 0) {
        await handleAction('cmd:surfmenu', chatId);
        break;
      }
      const { selected, invalid } = resolveProfileSelection(args);
      if (selected.length === 0) {
        await notify(`Profil tidak ditemukan: ${invalid.join(', ')}. Cek /surf.`);
        break;
      }
      for (const p of selected) {
        await startProfileSurfing(p);
      }
      break;
    }
    case '/surfstop':
    case '/stopsurf': {
      if (args.length === 0 || args[0].toLowerCase() === 'all') {
        await handleAction('cmd:surfstopall', chatId);
        break;
      }
      const { selected, invalid } = resolveProfileSelection(args);
      if (selected.length === 0) {
        await notify(`Profil tidak ditemukan: ${invalid.join(', ')}.`);
        break;
      }
      for (const p of selected) {
        await stopProfileSurfing(p, false);
      }
      await notify(`⏹ Surfing dihentikan untuk: ${selected.map((p) => p.name).join(', ')}`, false, buildSurfMenuView().markup);
      break;
    }
    case '/surfshot': {
      const p = args[0]
        ? findProfileByToken(args[0])
        : Array.from(profiles.values()).find((x) => x.surfPage && !x.surfPage.isClosed()) || getProfileOrFirst();
      if (!p) {
        await notify('Profil tidak ditemukan.');
        break;
      }
      await handleAction(`surfshot:${p.name}`, chatId);
      break;
    }
    case '/screen':
    case '/screenshot': {
      const p = args[0]
        ? findProfileByToken(args[0])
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
      if (activeXLogin) await closeActiveXLogin();
      await notify('Dibatalkan.', true);
      break;
    case '/help':
      await notify(
        [
          'PERINTAH MULTI-PROFIL ([PR] & [VB]):',
          '/menu - Status & tombol kontrol',
          '/pick - Pilih akun 1, 2, 3, 4+ untuk dijalankan',
          '/profiles - Daftar & tombol tiap profil',
          '/addprofile akun2 - Buat profil PR.Social',
          '/addvboost vb1 - Buat profil VBoost.io (IG terpisah)',
          '/setplatform <no/nama> pr|vboost - Ubah platform profil',
          '/delprofile [nomor/nama] - Mode hapus profil (konfirmasi)',
          '/setpr <nomor/nama> - Set cookies PR.Social',
          '/setvb <nomor/nama> - Set cookies VBoost.io',
          '/setig <nomor/nama> - Set cookies IG profil',
          '/setx <nomor/nama> - Set cookies X (Twitter) profil PR',
          '/loginx <nomor/nama> [+62...|email|@user] - Login X (OTP/sandi)',
          '/loginxp <nomor/nama> [+62...|email|@user] - Login X pakai sandi',
          '/xmode <nomor/nama> all|follow|off - Mode tugas X',
          '/setproxy <nomor/nama> http://user:pass@ip:port',
          '/run 1 3  atau  /run 1,2,4  atau  /run 1-3',
          '/stop [nomor/nama/all] - Jeda akun terpilih / semua',
          '/surf [nomor/nama|1,2] - Web Surfing pr.social/tools',
          '/surfstop [nomor/nama|all] - Hentikan Web Surfing',
          '/surfshot [nomor/nama] - Screenshot tab Web Surfing',
          '/check [nomor/nama] - Cek saldo & login',
          '/wd [nomor/nama] [nominal] - Withdraw USDT BEP20 (PR)',
          '/setwallet <nomor/nama> <0x...|off> - Set alamat BEP20',
          '/autowd <nomor/nama> <nominal|off> - Reminder saldo WD',
          '/screen [nomor/nama] - Screenshot layar IG / VBoost',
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
  await cleanupAllPendingWithdraws();
  await closeActiveXLogin();
  await stopAllSurfing();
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
