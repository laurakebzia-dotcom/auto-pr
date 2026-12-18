import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT) || 3000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ALLOWED_IG_ACTIONS = new Set(['comment', 'comment_custom', 'follow', 'like']);

interface RawCookie {
  name?: string;
  value?: string;
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string | null;
  expirationDate?: number;
}

function parseCookieArray(input: unknown, defaultDomain = '.instagram.com'): RawCookie[] {
  if (!input) return [];
  if (Array.isArray(input)) return input as RawCookie[];
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed as RawCookie[];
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
      .filter(Boolean) as RawCookie[];
  }
  return [];
}

function parseCookieHeader(input: unknown, allowedDomains?: string[]): string {
  if (!input) return '';

  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as RawCookie[];
        return buildHeaderFromArray(parsed, allowedDomains);
      } catch {
        throw new Error('Format JSON cookie tidak valid.');
      }
    }
    return trimmed;
  }

  if (Array.isArray(input)) {
    return buildHeaderFromArray(input as RawCookie[], allowedDomains);
  }

  throw new Error('Format cookie harus berupa array JSON atau string header Cookie.');
}

function buildHeaderFromArray(items: RawCookie[], allowedDomains?: string[]): string {
  const dedup = new Map<string, string>();
  for (const item of items) {
    if (!item || typeof item.name !== 'string' || typeof item.value !== 'string') continue;
    if (allowedDomains && item.domain) {
      const domainLower = item.domain.toLowerCase();
      const matches = allowedDomains.some((d) => domainLower.includes(d));
      if (!matches) continue;
    }
    dedup.set(item.name, item.value);
  }
  return Array.from(dedup.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function toPlaywrightCookies(items: RawCookie[], defaultDomain: string) {
  // Filter out conflicting mobile screen cookies (wd, dpr) when running a desktop stealth viewport
  const filtered = items.filter(
    (c) => c && c.name && typeof c.value === 'string' && c.name !== 'wd' && c.name !== 'dpr'
  );
  return filtered.map((c) => {
    let sameSite: 'Strict' | 'Lax' | 'None' = 'Lax';
    if (c.sameSite === 'strict' || c.sameSite === 'Strict') sameSite = 'Strict';
    else if (c.sameSite === 'no_restriction' || c.sameSite === 'None') sameSite = 'None';

    const cookie: {
      name: string;
      value: string;
      domain: string;
      path: string;
      httpOnly: boolean;
      secure: boolean;
      sameSite: 'Strict' | 'Lax' | 'None';
      expires?: number;
    } = {
      name: c.name!,
      value: c.value!,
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

async function fetchJsonWithTimeout(
  url: string,
  options: RequestInit & { timeoutMs?: number } = {}
): Promise<{ status: number; data: any; rawText: string }> {
  const { timeoutMs = 30000, ...rest } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...rest, signal: controller.signal });
    const rawText = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
    return { status: res.status, data, rawText };
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min: number, max: number) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// Persistent reusable Chromium session for Instagram so repeated tasks share one warm browser fingerprint
interface IgRunnerSession {
  cookieSignature: string;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  lastUsedAt: number;
}

let activeIgSession: IgRunnerSession | null = null;
let sessionLock: Promise<void> = Promise.resolve();

async function closeIgSession() {
  if (!activeIgSession) return;
  const s = activeIgSession;
  activeIgSession = null;
  await s.browser.close().catch(() => {});
}

setInterval(() => {
  if (activeIgSession && Date.now() - activeIgSession.lastUsedAt > 10 * 60 * 1000) {
    closeIgSession().catch(() => {});
  }
}, 60 * 1000).unref();

let browserInstallPromise: Promise<string> | null = null;

function findExistingChromiumExecutable(preferredRoot?: string): string | undefined {
  const customExec =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROMIUM_PATH;
  if (customExec && fs.existsSync(customExec)) {
    return customExec;
  }

  if (!preferredRoot) {
    try {
      const defaultExec = chromium.executablePath();
      if (defaultExec && fs.existsSync(defaultExec)) {
        return defaultExec;
      }
    } catch {
      // ignore
    }
  }

  const candidateRoots = Array.from(
    new Set(
      [
        preferredRoot,
        process.env.PLAYWRIGHT_BROWSERS_PATH,
        '/ms-playwright',
        '/www-data-home/.cache/ms-playwright',
        '/root/.cache/ms-playwright',
        path.join(os.homedir(), '.cache', 'ms-playwright'),
        path.join(os.tmpdir(), 'ms-playwright'),
      ].filter((x): x is string => Boolean(x))
    )
  );

  for (const root of candidateRoots) {
    if (!fs.existsSync(root)) continue;
    for (const directSub of ['chrome-headless-shell-linux64', 'chrome-headless-shell-linux-arm64']) {
      const directShell = path.join(root, directSub, 'chrome-headless-shell');
      if (fs.existsSync(directShell)) return directShell;
    }

    let entries: string[] = [];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }

    const headlessShellDirs = entries
      .filter((e) => e.startsWith('chromium_headless_shell-'))
      .sort()
      .reverse();
    for (const dir of headlessShellDirs) {
      for (const sub of ['chrome-headless-shell-linux64', 'chrome-headless-shell-linux-arm64']) {
        const bin = path.join(root, dir, sub, 'chrome-headless-shell');
        if (fs.existsSync(bin)) return bin;
      }
    }

    const chromiumDirs = entries
      .filter((e) => e.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const dir of chromiumDirs) {
      for (const sub of ['chrome-linux64', 'chrome-linux-arm64', 'chrome-linux']) {
        const bin = path.join(root, dir, sub, 'chrome');
        if (fs.existsSync(bin)) return bin;
      }
    }
  }

  const systemBins = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  for (const bin of systemBins) {
    if (fs.existsSync(bin)) return bin;
  }

  return undefined;
}

async function ensurePlaywrightBrowserInstalled(forceTmpInstall = false): Promise<string> {
  if (!forceTmpInstall) {
    const existing = findExistingChromiumExecutable();
    if (existing) return existing;
  }

  if (!browserInstallPromise) {
    browserInstallPromise = (async () => {
      const targetDir = path.join(os.tmpdir(), 'ms-playwright');
      fs.mkdirSync(targetDir, { recursive: true });
      const cliJs = path.resolve(process.cwd(), 'node_modules', 'playwright', 'cli.js');

      if (fs.existsSync(cliJs)) {
        await execFileAsync(process.execPath, [cliJs, 'install', 'chromium-headless-shell'], {
          env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: targetDir },
          timeout: 180000,
        });
      } else {
        await execFileAsync('npx', ['playwright', 'install', 'chromium-headless-shell'], {
          env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: targetDir },
          timeout: 180000,
        });
      }

      const found = findExistingChromiumExecutable(targetDir);
      if (!found) {
        throw new Error('Browser Chromium gagal diunduh ke direktori sementara server.');
      }
      return found;
    })().finally(() => {
      browserInstallPromise = null;
    });
  }

  return browserInstallPromise;
}

async function launchChromiumSafely(): Promise<Browser> {
  const launchArgs = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-blink-features=AutomationControlled',
    '--disable-dev-shm-usage',
    '--disable-infobars',
    '--window-size=1366,860',
  ];

  const executablePath = await ensurePlaywrightBrowserInstalled(false);
  try {
    return await chromium.launch({
      executablePath,
      headless: true,
      args: launchArgs,
    });
  } catch {
    const fallbackPath = await ensurePlaywrightBrowserInstalled(true);
    return chromium.launch({
      executablePath: fallbackPath,
      headless: true,
      args: launchArgs,
    });
  }
}

async function getOrCreateIgPage(igCookiesList: RawCookie[]): Promise<Page> {
  const signature = crypto
    .createHash('sha256')
    .update(JSON.stringify(igCookiesList.map((c) => `${c.name}=${c.value}`)))
    .digest('hex');

  if (activeIgSession && activeIgSession.cookieSignature === signature) {
    try {
      if (!activeIgSession.page.isClosed()) {
        activeIgSession.lastUsedAt = Date.now();
        return activeIgSession.page;
      }
    } catch {
      // recreate below
    }
  }

  await closeIgSession();

  const browser = await launchChromiumSafely();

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

  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en', 'id'] });
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
    Object.defineProperty(navigator, 'plugins', {
      get: () => [
        { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer' },
        { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai' },
        { name: 'Native Client', filename: 'internal-nacl-plugin' },
      ],
    });
    (window as any).chrome = {
      runtime: {},
      loadTimes: () => ({}),
      csi: () => ({}),
    };
  });

  await context.addCookies(toPlaywrightCookies(igCookiesList, '.instagram.com'));
  const page = await context.newPage();

  activeIgSession = {
    cookieSignature: signature,
    browser,
    context,
    page,
    lastUsedAt: Date.now(),
  };
  return page;
}

async function humanMoveAndClick(page: Page, target: ReturnType<Page['locator']>) {
  await target.scrollIntoViewIfNeeded().catch(() => {});
  await sleep(randomBetween(250, 650));
  const box = await target.boundingBox().catch(() => null);
  if (box && box.width > 0 && box.height > 0) {
    const startX = randomBetween(120, 480);
    const startY = randomBetween(120, 420);
    await page.mouse.move(startX, startY, { steps: randomBetween(4, 9) }).catch(() => {});
    const targetX = box.x + box.width * (0.35 + Math.random() * 0.3);
    const targetY = box.y + box.height * (0.35 + Math.random() * 0.3);
    await page.mouse.move(targetX, targetY, { steps: randomBetween(8, 16) }).catch(() => {});
    await sleep(randomBetween(180, 420));
    await page.mouse.click(targetX, targetY, { delay: randomBetween(45, 115) });
  } else {
    await target.click({ timeout: 10000 });
  }
}

async function detectInstagramSecurityState(page: Page): Promise<{ blocked: boolean; code: string; reason: string }> {
  const url = page.url();
  if (/\/accounts\/login/i.test(url)) {
    return {
      blocked: true,
      code: 'IG_LOGIN_REQUIRED',
      reason: 'Sesi cookies Instagram kedaluwarsa atau diarahkan ke halaman login.',
    };
  }
  if (/\/challenge|\/accounts\/suspended/i.test(url)) {
    return {
      blocked: true,
      code: 'IG_CHALLENGE_REQUIRED',
      reason: 'Instagram meminta verifikasi keamanan / challenge. Hentikan bot sementara dan cek akun di browser.',
    };
  }

  const loginInputs = await page.locator('input[name="username"], input[name="password"]').count().catch(() => 0);
  if (loginInputs > 0) {
    return {
      blocked: true,
      code: 'IG_LOGIN_REQUIRED',
      reason: 'Form login Instagram muncul. Perbarui cookies Instagram Anda.',
    };
  }

  const bodyText = await page.locator('body').innerText().catch(() => '');
  if (
    /try again later|we restrict certain activity|action blocked|coba lagi nanti|kami membatasi aktivitas tertentu/i.test(
      bodyText
    )
  ) {
    return {
      blocked: true,
      code: 'IG_ACTION_BLOCKED',
      reason: 'Instagram menampilkan pembatasan sementara (Try Again Later / Action Blocked). Berhenti otomatis agar akun aman.',
    };
  }
  if (/confirm it'?s you|we suspect automated behavior|help us confirm|bantu kami mengonfirmasi/i.test(bodyText)) {
    return {
      blocked: true,
      code: 'IG_CHALLENGE_REQUIRED',
      reason: 'Instagram menampilkan deteksi verifikasi otomatis. Berhenti otomatis demi keamanan akun.',
    };
  }

  return { blocked: false, code: '', reason: '' };
}

function normalizeIgTargetUrl(targetUrl: string, target: string): string {
  const raw = (targetUrl || '').trim();
  if (raw) {
    if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
    return `https://${raw.replace(/^\/+/, '')}`;
  }
  const cleanHandle = (target || '').trim().replace(/^@+/, '');
  if (cleanHandle) {
    return `https://www.instagram.com/${cleanHandle}/`;
  }
  return '';
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.post('/api/check-login', async (req, res) => {
    try {
      const { prCookies, instagramCookies } = req.body ?? {};
      const prCookieHeader = parseCookieHeader(prCookies, ['pr.social']);
      const igCookieHeader = parseCookieHeader(instagramCookies, ['instagram.com']);

      if (!prCookieHeader && !igCookieHeader) {
        res.status(400).json({ ok: false, error: 'Masukkan minimal satu set cookies.' });
        return;
      }

      const result: any = {
        ok: true,
        prSocial: {
          authenticated: false,
          instagramAccounts: [],
        },
        instagram: {
          authenticated: false,
        },
        accountsMatch: false,
      };

      if (prCookieHeader) {
        try {
          const [meRes, socialsRes, cabTasksRes] = await Promise.all([
            fetchJsonWithTimeout('https://pr.social/api/auth/me', {
              headers: {
                Cookie: prCookieHeader,
                'User-Agent': USER_AGENT,
                Accept: 'application/json',
              },
            }),
            fetchJsonWithTimeout('https://pr.social/api/profile/socials', {
              headers: {
                Cookie: prCookieHeader,
                'User-Agent': USER_AGENT,
                Accept: 'application/json',
              },
            }),
            fetchJsonWithTimeout('https://pr.social/api/cabinet/tasks', {
              headers: {
                Cookie: prCookieHeader,
                'User-Agent': USER_AGENT,
                Accept: 'application/json',
              },
            }),
          ]);

          if (meRes.status === 200 && meRes.data?.ok && meRes.data?.user) {
            result.prSocial.authenticated = true;
            result.prSocial.user = meRes.data.user;

            const platforms =
              socialsRes.data?.platforms || socialsRes.data?.socials || socialsRes.data || [];
            if (Array.isArray(platforms)) {
              const igPlatform = platforms.find((p: any) => p.platform === 'instagram');
              result.prSocial.instagramAccounts = igPlatform?.accounts || [];
            }

            if (cabTasksRes.data?.ok) {
              result.prSocial.todayStats = cabTasksRes.data.today;
              result.prSocial.instagramLevel = cabTasksRes.data.levels?.instagram || null;
              result.prSocial.siteKinds = cabTasksRes.data.site_kinds || {};
            }
          } else {
            result.prSocial.error =
              meRes.data?.error ||
              `Cookie PR.Social tidak valid atau kedaluwarsa (HTTP ${meRes.status}).`;
          }
        } catch (err: any) {
          result.prSocial.error = err?.message || 'Gagal menghubungi pr.social';
        }
      } else {
        result.prSocial.error = 'Cookies PR.Social belum diisi.';
      }

      if (igCookieHeader) {
        try {
          const igRes = await fetchJsonWithTimeout('https://www.instagram.com/', {
            headers: {
              Cookie: igCookieHeader,
              'User-Agent': USER_AGENT,
              Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Accept-Language': 'en-US,en;q=0.9',
            },
          });

          const html = igRes.rawText || '';
          const usernameMatch = html.match(/"username":"([^"]+)"/);
          const fullNameMatch = html.match(/"full_name":"([^"]*)"/);
          const viewerIdMatch =
            html.match(/"viewerId":"([^"]+)"/) || html.match(/"actorID":"(\d+)"/);

          if (igRes.status === 200 && usernameMatch?.[1] && viewerIdMatch?.[1]) {
            result.instagram.authenticated = true;
            result.instagram.account = {
              user_id_str: viewerIdMatch[1],
              username: usernameMatch[1],
              full_name: fullNameMatch?.[1] || usernameMatch[1],
            };
          } else {
            result.instagram.error = `Cookie Instagram tidak valid atau sesi habis (HTTP ${igRes.status}).`;
          }
        } catch (err: any) {
          result.instagram.error = err?.message || 'Gagal menghubungi instagram.com';
        }
      } else {
        result.instagram.error = 'Cookies Instagram belum diisi.';
      }

      if (result.prSocial.authenticated && result.instagram.authenticated) {
        const igUsername = (result.instagram.account?.username || '').toLowerCase();
        result.accountsMatch = result.prSocial.instagramAccounts.some(
          (acc: any) =>
            (acc.username || '').toLowerCase() === igUsername && acc.status === 'approved'
        );
      }

      res.json(result);
    } catch (err: any) {
      res.status(400).json({ ok: false, error: err?.message || 'Permintaan tidak valid.' });
    }
  });

  app.post('/api/tasks/instagram', async (req, res) => {
    try {
      const { prCookies, actions } = req.body ?? {};
      const prCookieHeader = parseCookieHeader(prCookies, ['pr.social']);
      if (!prCookieHeader) {
        res.status(400).json({ ok: false, error: 'Cookies PR.Social wajib diisi.', tasks: [] });
        return;
      }

      const cabRes = await fetchJsonWithTimeout('https://pr.social/api/cabinet/tasks', {
        headers: {
          Cookie: prCookieHeader,
          'User-Agent': USER_AGENT,
          Accept: 'application/json',
        },
      });

      if (cabRes.status !== 200 || !cabRes.data?.ok) {
        res.status(cabRes.status === 401 ? 401 : 502).json({
          ok: false,
          error: cabRes.data?.error || 'Sesi PR.Social tidak valid.',
          tasks: [],
        });
        return;
      }

      const siteKinds: Record<string, number> = cabRes.data.site_kinds || {};
      const allRows: any[] = [];
      let page = 1;
      let totalPages = 1;
      let latestListMeta: any = null;

      while (page <= totalPages && page <= 10) {
        const listRes = await fetchJsonWithTimeout(
          `https://pr.social/api/cabinet/tasks/list?sort=reward&p=${page}&net=instagram`,
          {
            headers: {
              Cookie: prCookieHeader,
              'User-Agent': USER_AGENT,
              Accept: 'application/json',
            },
          }
        );

        if (listRes.status !== 200 || !listRes.data?.ok) break;
        latestListMeta = listRes.data;
        const rows = listRes.data.list?.rows || [];
        allRows.push(...rows);
        totalPages = Math.max(1, Number(listRes.data.list?.pages || 1));
        page += 1;
      }

      const uniqueRowsMap = new Map<number, any>();
      for (const r of allRows) {
        if (r && r.id != null && !uniqueRowsMap.has(Number(r.id))) {
          uniqueRowsMap.set(Number(r.id), r);
        }
      }
      const uniqueRows = Array.from(uniqueRowsMap.values());

      const requestedActions =
        Array.isArray(actions) && actions.length > 0
          ? new Set(actions.filter((a: string) => ALLOWED_IG_ACTIONS.has(a)))
          : ALLOWED_IG_ACTIONS;

      const filtered = uniqueRows
        .filter((r) => r.platform === 'instagram' && requestedActions.has(r.action))
        .map((r) => ({
          id: r.id,
          platform: r.platform,
          action: r.action,
          label: r.label,
          target: r.target || '',
          reward: Number(r.reward || 0),
          left: Number(r.left || 0),
          level: r.level || null,
          verificationMode: siteKinds[`instagram:${r.action}`] ? 'api-check' : 'screenshot',
        }));

      res.json({
        ok: true,
        balance: latestListMeta?.balance ?? cabRes.data?.balance,
        totalInstagram: uniqueRows.length,
        filteredCount: filtered.length,
        cooldownSec: cabRes.data.cooldown_sec ?? 5,
        active: cabRes.data.active || null,
        siteKinds,
        tasks: filtered,
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'Gagal memuat daftar tugas.', tasks: [] });
    }
  });

  app.post('/api/tasks/start', async (req, res) => {
    try {
      const { prCookies, orderId, socialAccountId } = req.body ?? {};
      const prCookieHeader = parseCookieHeader(prCookies, ['pr.social']);
      if (!prCookieHeader || !orderId) {
        res.status(400).json({ ok: false, error: 'Cookies PR.Social dan orderId diperlukan.' });
        return;
      }

      const r = await fetchJsonWithTimeout(
        `https://pr.social/api/tasks/${encodeURIComponent(String(orderId))}/start`,
        {
          method: 'POST',
          headers: {
            Cookie: prCookieHeader,
            'User-Agent': USER_AGENT,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(socialAccountId ? { social_account_id: socialAccountId } : {}),
        }
      );

      res.status(r.status).json(r.data ?? { ok: false, error: `Respons bukan JSON (HTTP ${r.status})` });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'Gagal memulai tugas.' });
    }
  });

  app.post('/api/tasks/execute', async (req, res) => {
    // Serialize browser execution so only one task uses the shared stealth context at a time
    const prevLock = sessionLock;
    let releaseLock!: () => void;
    sessionLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await prevLock;

    const logs: string[] = [];
    try {
      const {
        prCookies,
        instagramCookies,
        orderId,
        socialAccountId,
        actions,
        skipOrderIds = [],
        autoFallback = true,
      } = req.body ?? {};
      const prCookieHeader = parseCookieHeader(prCookies, ['pr.social']);
      const igCookiesList = parseCookieArray(instagramCookies, '.instagram.com').filter(
        (c) => !c.domain || c.domain.toLowerCase().includes('instagram.com')
      );

      if (!prCookieHeader || igCookiesList.length === 0) {
        res.status(400).json({
          ok: false,
          error: 'Cookies PR.Social dan Cookies Instagram wajib diisi.',
          logs,
        });
        return;
      }

      const requestedActions =
        Array.isArray(actions) && actions.length > 0
          ? new Set(actions.filter((a: string) => ALLOWED_IG_ACTIONS.has(a)))
          : ALLOWED_IG_ACTIONS;

      const RETRYABLE_START_CODES = new Set([
        'SLOTS_TAKEN',
        'DRIP_COOLDOWN',
        'ALREADY_CLAIMED',
        'NOT_FOUND',
      ]);

      async function tryStartOrder(id: number) {
        logs.push(`Memulai tugas Instagram #${id} di PR.Social...`);
        return fetchJsonWithTimeout(
          `https://pr.social/api/tasks/${encodeURIComponent(String(id))}/start`,
          {
            method: 'POST',
            headers: {
              Cookie: prCookieHeader,
              'User-Agent': USER_AGENT,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify(socialAccountId ? { social_account_id: socialAccountId } : {}),
          }
        );
      }

      let activeOrderId: number | null = null;
      let startData: any = null;
      let lastErrCode = '';
      let lastErrStatus = 400;
      let lastErrMsg = 'Gagal memulai tugas.';
      let waitSec = 0;
      const skipSet = new Set<number>(
        Array.isArray(skipOrderIds) ? skipOrderIds.map((id: unknown) => Number(id)) : []
      );
      const triedIds: number[] = [];
      const newlySkippedIds: number[] = [];

      // Check if PR.Social already has an active Instagram task
      const cabInfo = await fetchJsonWithTimeout('https://pr.social/api/cabinet/tasks', {
        headers: {
          Cookie: prCookieHeader,
          'User-Agent': USER_AGENT,
          Accept: 'application/json',
        },
      });
      if (cabInfo.status === 401) {
        res.status(401).json({
          ok: false,
          code: 'PR_LOGIN_REQUIRED',
          error: 'Sesi cookies PR.Social kedaluwarsa. Perbarui cookies PR.Social Anda.',
          logs,
        });
        return;
      }
      if (cabInfo.status !== 200 || !cabInfo.data?.ok) {
        res.status(502).json({
          ok: false,
          code: 'PR_NETWORK_ERROR',
          error: cabInfo.data?.error || `PR.Social tidak merespons (HTTP ${cabInfo.status}).`,
          logs,
        });
        return;
      }

      const siteKinds: Record<string, number> = cabInfo.data?.site_kinds || {};
      const existingActive = cabInfo.data?.active;

      if (existingActive && existingActive.platform === 'instagram' && !orderId) {
        if (ALLOWED_IG_ACTIONS.has(existingActive.action)) {
          activeOrderId = Number(existingActive.order_id);
          startData = {
            ok: true,
            task: {
              action: existingActive.action,
              target_url: existingActive.target_url,
              target_username: existingActive.target,
              worker_reward: existingActive.reward,
            },
            completion: {
              assigned_comment: existingActive.comment,
            },
            send_after: existingActive.send_after,
            submit_after_sec: 5,
            site_check: existingActive.site_check,
          };
          logs.push(`Melanjutkan tugas Instagram aktif #${activeOrderId} (${existingActive.action})...`);
        }
      }

      if (!activeOrderId && orderId && !skipSet.has(Number(orderId))) {
        const initialId = Number(orderId);
        triedIds.push(initialId);
        const firstRes = await tryStartOrder(initialId);
        if (firstRes.status === 200 && firstRes.data?.ok) {
          activeOrderId = initialId;
          startData = firstRes.data;
        } else {
          lastErrCode = firstRes.data?.code || '';
          lastErrStatus = firstRes.status >= 400 ? firstRes.status : 400;
          lastErrMsg = firstRes.data?.error || `Gagal start tugas (HTTP ${firstRes.status})`;
          waitSec = Number(firstRes.data?.wait_sec || 0);
          logs.push(`PR.Social menolak start #${initialId}: ${lastErrCode} ${lastErrMsg}`);
          if (RETRYABLE_START_CODES.has(lastErrCode)) {
            newlySkippedIds.push(initialId);
          }
        }
      }

      if (!activeOrderId && (autoFallback || !orderId)) {
        const canFallback = !orderId || RETRYABLE_START_CODES.has(lastErrCode);
        if (canFallback) {
          logs.push('Memindai antrean tugas Instagram (Follow, Like, Comment)...');
          let pagesCount = 1;
          for (let pageNum = 1; pageNum <= Math.min(pagesCount, 10) && !activeOrderId; pageNum++) {
            const listRes = await fetchJsonWithTimeout(
              `https://pr.social/api/cabinet/tasks/list?sort=reward&p=${pageNum}&net=instagram`,
              {
                headers: {
                  Cookie: prCookieHeader,
                  'User-Agent': USER_AGENT,
                  Accept: 'application/json',
                },
              }
            );

            if (listRes.status !== 200 || !listRes.data?.ok) break;
            pagesCount = Math.max(1, Number(listRes.data.list?.pages || 1));

            const fallbackRows = (listRes.data.list?.rows || [])
              .filter(
                (r: any) =>
                  r.platform === 'instagram' &&
                  requestedActions.has(r.action) &&
                  !triedIds.includes(r.id) &&
                  !skipSet.has(r.id)
              )
              .sort((a: any, b: any) => Number(b.left || 0) - Number(a.left || 0));

            for (const row of fallbackRows.slice(0, 10)) {
              triedIds.push(row.id);
              const r = await tryStartOrder(row.id);
              if (r.status === 200 && r.data?.ok) {
                activeOrderId = row.id;
                startData = r.data;
                break;
              }
              const errCode = r.data?.code || '';
              const errMsg = r.data?.error || `Gagal start tugas (HTTP ${r.status})`;
              lastErrCode = errCode;
              lastErrStatus = r.status >= 400 ? r.status : 400;
              lastErrMsg = errMsg;
              waitSec = Number(r.data?.wait_sec || 0);
              logs.push(`PR.Social menolak start #${row.id}: ${errCode} ${errMsg}`);

              if (RETRYABLE_START_CODES.has(errCode)) {
                newlySkippedIds.push(row.id);
                continue;
              }
              break;
            }

            if (lastErrCode && !RETRYABLE_START_CODES.has(lastErrCode)) {
              break;
            }
          }
        }
      }

      if (!activeOrderId || !startData) {
        const finalCode = lastErrCode || 'NO_TASKS';
        const statusCode = finalCode === 'NO_TASKS' ? 200 : lastErrStatus;
        res.status(statusCode).json({
          ok: false,
          code: finalCode,
          error:
            finalCode === 'NO_TASKS'
              ? 'Belum ada tugas Instagram yang tersedia saat ini.'
              : lastErrMsg || 'Tidak ada tugas Instagram yang tersedia.',
          waitSec,
          triedIds,
          skippedIds: newlySkippedIds,
          logs,
        });
        return;
      }

      const taskObj = startData.task || {};
      const completionObj = startData.completion || {};
      const action = taskObj.action || '';
      const targetHandle = taskObj.target_username || taskObj.target || '';
      const targetUrl = normalizeIgTargetUrl(taskObj.target_url || startData.target_url || '', targetHandle);
      const commentText = (
        completionObj.assigned_comment ||
        startData.comment ||
        taskObj.comment ||
        ''
      ).trim();
      const submitAfterSec = Number(startData.submit_after_sec || 5);
      const usesApiCheck = Boolean(
        siteKinds[`instagram:${action}`] ||
          startData.site_check ||
          action === 'follow' ||
          action === 'like'
      );

      if (!ALLOWED_IG_ACTIONS.has(action) || !targetUrl) {
        await fetchJsonWithTimeout(
          `https://pr.social/api/tasks/${encodeURIComponent(String(activeOrderId))}/cancel`,
          {
            method: 'POST',
            headers: { Cookie: prCookieHeader, 'User-Agent': USER_AGENT, 'Content-Type': 'application/json' },
            body: '{}',
          }
        ).catch(() => {});
        res.status(400).json({
          ok: false,
          error: `Target/aksi tugas Instagram tidak valid (${action}).`,
          logs,
        });
        return;
      }

      logs.push(`Membuka Instagram: ${targetUrl} (aksi: ${action})`);

      const cancelActiveOrder = async (reasonMsg: string) => {
        await fetchJsonWithTimeout(
          `https://pr.social/api/tasks/${encodeURIComponent(String(activeOrderId))}/cancel`,
          {
            method: 'POST',
            headers: { Cookie: prCookieHeader, 'User-Agent': USER_AGENT, 'Content-Type': 'application/json' },
            body: '{}',
          }
        ).catch(() => {});
        logs.push(`Tugas #${activeOrderId} dibatalkan otomatis: ${reasonMsg}`);
      };

      try {
        const page = await getOrCreateIgPage(igCookiesList);
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await sleep(randomBetween(3200, 5000));

        // Slight human scroll to simulate natural reading before interacting
        await page.mouse.wheel(0, randomBetween(80, 220)).catch(() => {});
        await sleep(randomBetween(700, 1400));

        const secState = await detectInstagramSecurityState(page);
        if (secState.blocked) {
          await cancelActiveOrder(secState.code);
          await closeIgSession();
          res.status(409).json({
            ok: false,
            code: secState.code,
            orderId: activeOrderId,
            action,
            skippedIds: [...newlySkippedIds, activeOrderId],
            error: secState.reason,
            logs,
          });
          return;
        }

        // Check if account/post is unavailable or broken page
        const unavailableText = await page.locator('body').innerText().catch(() => '');
        if (/sorry, this page isn'?t available|halaman ini tidak tersedia/i.test(unavailableText)) {
          await cancelActiveOrder('IG_TARGET_UNAVAILABLE');
          res.status(404).json({
            ok: false,
            code: 'IG_TARGET_UNAVAILABLE',
            orderId: activeOrderId,
            action,
            skippedIds: [...newlySkippedIds, activeOrderId],
            error: 'Halaman target Instagram tidak tersedia atau sudah dihapus.',
            logs,
          });
          return;
        }

        let shotBuffer: Buffer | null = null;

        if (action === 'follow') {
          // Wait briefly for main profile container and detect restricted/private walls
          await page.locator('header, main').first().waitFor({ state: 'visible', timeout: 12000 }).catch(() => {});
          const restrictedText = await page.locator('body').innerText().catch(() => '');
          if (/restricted profile|must be \d+ years old|akun dibatasi/i.test(restrictedText)) {
            await cancelActiveOrder('IG_RESTRICTED_PROFILE');
            res.status(409).json({
              ok: false,
              code: 'IG_RESTRICTED_PROFILE',
              orderId: activeOrderId,
              action,
              skippedIds: [...newlySkippedIds, activeOrderId],
              error: 'Profil Instagram target dibatasi usia/wilayah. Melewati ke tugas berikutnya.',
              logs: [...logs, 'Profil target dibatasi (Restricted profile), tugas dibatalkan & dilewati.'],
            });
            return;
          }

          // Match exact Instagram profile Follow button verified from live DOM:
          // <button class=" _aswp _aswr ...">Follow</button> inside profile header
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

            // Wait up to 10s for Instagram Follow button transition (Follow -> spinner -> Following / Requested)
            for (let poll = 0; poll < 10; poll++) {
              await sleep(1000);
              const postClickSec = await detectInstagramSecurityState(page);
              if (postClickSec.blocked) {
                await cancelActiveOrder(postClickSec.code);
                await closeIgSession();
                res.status(409).json({
                  ok: false,
                  code: postClickSec.code,
                  orderId: activeOrderId,
                  action,
                  error: postClickSec.reason,
                  logs,
                });
                return;
              }
              const btnTexts = await page
                .evaluate(() =>
                  Array.from(document.querySelectorAll('header button, main section button, button._aswp'))
                    .filter((el) => (el as HTMLElement).offsetParent !== null)
                    .map((el) => ((el as HTMLElement).innerText || '').trim())
                )
                .catch(() => [] as string[]);

              const settled = btnTexts.find((t) =>
                /^(following|requested|mengikuti|diminta)$/i.test(t)
              );
              if (settled) {
                afterText = settled;
                break;
              }
              const stillFollow = btnTexts.find((t) =>
                /^(follow|follow back|ikuti|ikuti balik)$/i.test(t)
              );
              if (stillFollow) afterText = stillFollow;
            }

            if (!/^(following|requested|mengikuti|diminta)$/i.test(afterText)) {
              logs.push(`Respon elemen Follow tetap "${afterText}" (tidak berubah ke Following).`);
              await cancelActiveOrder('IG_FOLLOW_NOT_APPLIED');
              res.status(409).json({
                ok: false,
                code: 'IG_FOLLOW_NOT_APPLIED',
                orderId: activeOrderId,
                action,
                skippedIds: [...newlySkippedIds, activeOrderId],
                error: `Klik Follow tidak berubah ke Following ("${afterText || 'kosong'}"). Kemungkinan Instagram membatasi aksi sementara.`,
                logs,
              });
              return;
            }
          } else {
            logs.push(`Profil sudah berstatus "${beforeText}", melanjutkan verifikasi.`);
          }

          logs.push(`Respon elemen Follow: "${beforeText}" -> "${afterText}"`);
        } else if (action === 'like') {
          // Only select the main post Like SVG (24x24, NOT 16x16 comment heart icons)
          const mainUnlike = page
            .locator('svg[aria-label="Unlike"][width="24"], svg[aria-label="Batal Suka"][width="24"]')
            .first();
          const mainLike = page
            .locator('svg[aria-label="Like"][width="24"], svg[aria-label="Suka"][width="24"]')
            .first();

          if ((await mainUnlike.count()) > 0) {
            logs.push('Postingan sudah berstatus Like (Unlike 24x24 terdeteksi).');
          } else {
            await mainLike.waitFor({ state: 'visible', timeout: 15000 });
            const likeClickTarget = mainLike.locator('xpath=ancestor::*[@role="button" or self::button][1]');
            await humanMoveAndClick(page, likeClickTarget);
            await sleep(randomBetween(2200, 3600));
            const likedNow = (await mainUnlike.count()) > 0;
            logs.push(`Tombol Like (24x24) diklik. Terkonfirmasi Unlike=${likedNow}`);
          }
        } else if (action === 'comment' || action === 'comment_custom') {
          if (!commentText) {
            await cancelActiveOrder('EMPTY_COMMENT');
            res.status(400).json({ ok: false, error: 'Teks komentar dari PR.Social kosong.', logs });
            return;
          }

          const commentBox = page
            .locator(
              'textarea[aria-label*="Add a comment" i], textarea[placeholder*="Add a comment" i], textarea[placeholder*="Tambahkan komentar" i]'
            )
            .first();
          await commentBox.waitFor({ state: 'visible', timeout: 15000 });
          await humanMoveAndClick(page, commentBox);
          await sleep(randomBetween(500, 1100));

          for (const ch of commentText) {
            await page.keyboard.type(ch, { delay: randomBetween(45, 115) });
          }
          await sleep(randomBetween(900, 1800));

          const postBtn = page
            .locator('form button[type="submit"], form div[role="button"]')
            .filter({ hasText: /^(Post|Kirim)$/i })
            .first();
          if ((await postBtn.count()) > 0) {
            await humanMoveAndClick(page, postBtn);
          } else {
            await page.keyboard.press('Enter');
          }
          await sleep(randomBetween(3200, 4800));
          logs.push(`Komentar dikirim: "${commentText}"`);
          shotBuffer = await page.screenshot({ type: 'jpeg', quality: 82 });
        }

        // Respect PR.Social minimum timer before sending check/submission
        let waitMs = Math.max(3000, submitAfterSec * 1000);
        if (startData.send_after) {
          const remaining = Date.parse(startData.send_after) - Date.now() + 1200;
          if (remaining > waitMs) waitMs = remaining;
        }
        await sleep(Math.min(waitMs, 25000));

        if (usesApiCheck) {
          let finalData: any = null;
          let verified = false;
          for (let attempt = 1; attempt <= 4; attempt++) {
            const checkRes = await fetchJsonWithTimeout(
              `https://pr.social/api/tasks/${encodeURIComponent(String(activeOrderId))}/api-check`,
              {
                method: 'POST',
                headers: {
                  Cookie: prCookieHeader,
                  'User-Agent': USER_AGENT,
                  'Content-Type': 'application/json',
                  Accept: 'application/json',
                },
                body: '{}',
              }
            );
            finalData = checkRes.data || {};
            logs.push(`API Check #${attempt}: ${JSON.stringify(finalData)}`);

            if (finalData.approved || finalData.code === 'queued') {
              verified = true;
              break;
            }
            if (finalData.code === 'too_fast' || finalData.code === 'rechecking') {
              const retrySec = Number(finalData.wait || 6) + 1;
              await sleep(Math.min(retrySec * 1000, 15000));
              continue;
            }
            break;
          }

          if (!verified) {
            const errCode = finalData?.code || 'API_CHECK_FAILED';
            await cancelActiveOrder(errCode);
            res.status(400).json({
              ok: false,
              code: errCode,
              orderId: activeOrderId,
              action,
              skippedIds: [...newlySkippedIds, activeOrderId],
              error: finalData?.error || `Verifikasi API gagal (${errCode}).`,
              logs,
            });
            return;
          }

          res.json({
            ok: true,
            orderId: activeOrderId,
            action,
            reward: Number(taskObj.worker_reward || taskObj.cost_per_task || 0),
            target: targetHandle || targetUrl,
            skippedIds: newlySkippedIds,
            result: finalData,
            logs,
          });
          return;
        }

        if (shotBuffer) {
          const hash = crypto.createHash('sha256').update(shotBuffer).digest('hex');
          const form = new FormData();
          form.append('prepared', '1');
          form.append('orig_hash', hash);
          form.append('screenshot', new Blob([new Uint8Array(shotBuffer)], { type: 'image/jpeg' }), 'screenshot.jpg');
          const subRes = await fetch(
            `https://pr.social/api/tasks/${encodeURIComponent(String(activeOrderId))}/submit`,
            {
              method: 'POST',
              headers: {
                Cookie: prCookieHeader,
                'User-Agent': USER_AGENT,
                Accept: 'application/json',
              },
              body: form,
            }
          );
          const subText = await subRes.text();
          let subData: any = null;
          try {
            subData = JSON.parse(subText);
          } catch {
            subData = { raw: subText.slice(0, 200) };
          }
          logs.push(`Upload screenshot: HTTP ${subRes.status} ${JSON.stringify(subData)}`);
          res.json({
            ok: subRes.ok && subData?.ok !== false,
            orderId: activeOrderId,
            action,
            reward: Number(taskObj.worker_reward || taskObj.cost_per_task || 0),
            target: targetHandle || targetUrl,
            skippedIds: newlySkippedIds,
            result: subData,
            logs,
          });
          return;
        }

        res.status(500).json({
          ok: false,
          code: 'VERIFY_INCOMPLETE',
          orderId: activeOrderId,
          action,
          skippedIds: [...newlySkippedIds, activeOrderId],
          error: 'Gagal menyelesaikan verifikasi tugas.',
          logs,
        });
      } catch (pwErr: any) {
        const msg = pwErr?.message || 'unknown';
        logs.push(`Error Playwright: ${msg}`);
        await cancelActiveOrder(msg);
        // Only reset browser context if page/browser crashed; keep warm session on single-profile timeouts
        if (/target page, context or browser has been closed|browser has been closed/i.test(msg)) {
          await closeIgSession();
        }
        res.status(500).json({
          ok: false,
          code: 'PLAYWRIGHT_ERROR',
          orderId: activeOrderId,
          action,
          skippedIds: [...newlySkippedIds, activeOrderId],
          error: msg || 'Gagal menjalankan tugas.',
          logs,
        });
      }
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'Server error.', logs });
    } finally {
      releaseLock();
    }
  });

  app.post('/api/runner/close', async (_req, res) => {
    await closeIgSession();
    res.json({ ok: true });
  });

  app.post('/api/tasks/api-check', async (req, res) => {
    try {
      const { prCookies, orderId } = req.body ?? {};
      const prCookieHeader = parseCookieHeader(prCookies, ['pr.social']);
      if (!prCookieHeader || !orderId) {
        res.status(400).json({ ok: false, error: 'Cookies PR.Social dan orderId diperlukan.' });
        return;
      }

      const r = await fetchJsonWithTimeout(
        `https://pr.social/api/tasks/${encodeURIComponent(String(orderId))}/api-check`,
        {
          method: 'POST',
          headers: {
            Cookie: prCookieHeader,
            'User-Agent': USER_AGENT,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({}),
        }
      );

      res.status(r.status).json(r.data ?? { ok: false, error: `Respons bukan JSON (HTTP ${r.status})` });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'Gagal memeriksa tugas.' });
    }
  });

  app.post('/api/tasks/cancel', async (req, res) => {
    try {
      const { prCookies, orderId } = req.body ?? {};
      const prCookieHeader = parseCookieHeader(prCookies, ['pr.social']);
      if (!prCookieHeader || !orderId) {
        res.status(400).json({ ok: false, error: 'Cookies PR.Social dan orderId diperlukan.' });
        return;
      }

      const r = await fetchJsonWithTimeout(
        `https://pr.social/api/tasks/${encodeURIComponent(String(orderId))}/cancel`,
        {
          method: 'POST',
          headers: {
            Cookie: prCookieHeader,
            'User-Agent': USER_AGENT,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({}),
        }
      );

      res.status(r.status).json(r.data ?? { ok: false, error: `Respons bukan JSON (HTTP ${r.status})` });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'Gagal membatalkan tugas.' });
    }
  });

  app.post('/api/tasks/my-history', async (req, res) => {
    try {
      const { prCookies } = req.body ?? {};
      const prCookieHeader = parseCookieHeader(prCookies, ['pr.social']);
      if (!prCookieHeader) {
        res.status(400).json({ ok: false, error: 'Cookies PR.Social diperlukan.', rows: [] });
        return;
      }

      const r = await fetchJsonWithTimeout(
        'https://pr.social/api/cabinet/my-tasks/list?src=manual&net=instagram',
        {
          headers: {
            Cookie: prCookieHeader,
            'User-Agent': USER_AGENT,
            Accept: 'application/json',
          },
        }
      );

      res.status(r.status).json({
        ok: Boolean(r.data?.ok),
        rows: r.data?.list?.rows || [],
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'Gagal memuat riwayat.', rows: [] });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, error: 'Endpoint API tidak ditemukan.' });
  });

  const isProduction =
    process.env.NODE_ENV === 'production' || Boolean(process.env.RAILWAY_ENVIRONMENT);

  if (isProduction) {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
