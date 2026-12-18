export interface WorkerConfig {
  actions: {
    comment: boolean;
    follow: boolean;
    like: boolean;
  };
  headless: boolean;
  delayMs: number;
  maxTasksPerRun: number;
  embedCookies: boolean;
  prCookiesRaw: string;
  instagramCookiesRaw: string;
}

function safeJsonArrayString(raw: string, fallbackVarName: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return `[]`;
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // Ignore invalid JSON here; fallback to comment placeholder
  }
  return `/* Tempel array JSON cookies ${fallbackVarName} di sini */\n[]`;
}

export function generatePlaywrightWorkerScript(config: WorkerConfig): string {
  const enabledActions: string[] = [];
  if (config.actions.comment) {
    enabledActions.push('comment', 'comment_custom');
  }
  if (config.actions.follow) {
    enabledActions.push('follow');
  }
  if (config.actions.like) {
    enabledActions.push('like');
  }
  if (enabledActions.length === 0) {
    enabledActions.push('comment', 'comment_custom', 'follow', 'like');
  }

  const prCookiesBlock = config.embedCookies
    ? safeJsonArrayString(config.prCookiesRaw, 'PR.Social')
    : `JSON.parse(fs.readFileSync(new URL('./cookies-pr.json', import.meta.url), 'utf8'))`;

  const igCookiesBlock = config.embedCookies
    ? safeJsonArrayString(config.instagramCookiesRaw, 'Instagram')
    : `JSON.parse(fs.readFileSync(new URL('./cookies-instagram.json', import.meta.url), 'utf8'))`;

  return `/**
 * PR.Social -> Instagram Full-Auto Loop Worker (Follow, Like, Comment)
 * Dilengkapi Stealth Anti-Bot, Jeda Custom 5-30 Detik (Default 8 Detik) + Jitter Acak, dan Deteksi Challenge/Action Block.
 *
 * Cara menjalankan di komputer / VPS:
 *   1. npm init -y
 *   2. npm install playwright
 *   3. npx playwright install chromium
 *   4. ${config.embedCookies ? 'node pr-instagram-worker.mjs' : 'Simpan cookies-pr.json & cookies-instagram.json di folder yang sama, lalu jalankan: node pr-instagram-worker.mjs'}
 *
 * Opsi CLI:
 *   --check-only        Hanya cek status login PR.Social & Instagram lalu keluar
 *   --headful           Tampilkan jendela browser Chromium
 *   --delay=8000        Jeda antar tugas dalam ms (5000-30000, default: ${config.delayMs})
 *   --max=0             Maksimum tugas per sesi; 0 = loop terus menerus (default: ${config.maxTasksPerRun})
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { chromium } from 'playwright';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ALLOWED_ACTIONS = new Set(${JSON.stringify(enabledActions)});

const ARGS = new Set(process.argv.slice(2));
const CHECK_ONLY = ARGS.has('--check-only');
const HEADLESS = ARGS.has('--headful') ? false : ${config.headless ? 'true' : 'false'};
const DELAY_ARG = process.argv.find((a) => a.startsWith('--delay='));
const MAX_ARG = process.argv.find((a) => a.startsWith('--max='));
const LOOP_DELAY_MS = DELAY_ARG ? Number(DELAY_ARG.split('=')[1]) : ${config.delayMs};
const MAX_TASKS = MAX_ARG ? Number(MAX_ARG.split('=')[1]) : ${config.maxTasksPerRun};

const PR_COOKIES_RAW = ${prCookiesBlock};
const INSTAGRAM_COOKIES_RAW = ${igCookiesBlock};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function toCookieHeader(items, domainFilter) {
  const map = new Map();
  for (const c of items) {
    if (!c || !c.name || typeof c.value !== 'string') continue;
    if (domainFilter && c.domain && !c.domain.toLowerCase().includes(domainFilter)) continue;
    map.set(c.name, c.value);
  }
  return Array.from(map.entries())
    .map(([k, v]) => \`\${k}=\${v}\`)
    .join('; ');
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

async function prFetch(path, prCookieHeader, init = {}) {
  const url = path.startsWith('http') ? path : \`https://pr.social\${path}\`;
  const headers = {
    Cookie: prCookieHeader,
    'User-Agent': USER_AGENT,
    Accept: 'application/json',
    ...(init.headers || {}),
  };
  const res = await fetch(url, { ...init, headers });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 300) };
  }
  return { ok: res.ok, status: res.status, data };
}

async function verifyLogins(prCookieHeader, igCookieHeader) {
  console.log('[1/4] Memeriksa sesi login PR.Social...');
  const me = await prFetch('/api/auth/me', prCookieHeader);
  if (!me.ok || !me.data?.ok || !me.data?.user) {
    throw new Error(\`Login PR.Social gagal (HTTP \${me.status}): \${JSON.stringify(me.data)}\`);
  }
  const user = me.data.user;
  console.log(\`  -> PR.Social OK: \${user.username} (\${user.email}) | Saldo: $\${user.balance}\`);

  const socials = await prFetch('/api/profile/socials', prCookieHeader);
  const platforms = socials.data?.platforms || socials.data?.socials || socials.data || [];
  const igPlatform = Array.isArray(platforms) ? platforms.find((p) => p.platform === 'instagram') : null;
  const approvedIg = (igPlatform?.accounts || []).filter((a) => a.status === 'approved');
  if (approvedIg.length === 0) {
    throw new Error('Tidak ada akun Instagram berstatus approved di PR.Social.');
  }

  console.log('[2/4] Memeriksa sesi login Instagram...');
  const igRes = await fetch('https://www.instagram.com/', {
    headers: {
      Cookie: igCookieHeader,
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  const html = await igRes.text();
  const usernameMatch = html.match(/"username":"([^"]+)"/);
  const fullNameMatch = html.match(/"full_name":"([^"]*)"/);
  const viewerIdMatch = html.match(/"viewerId":"([^"]+)"/) || html.match(/"actorID":"(\\d+)"/);

  if (!igRes.ok || !usernameMatch?.[1] || !viewerIdMatch?.[1]) {
    throw new Error(\`Login Instagram gagal (HTTP \${igRes.status}). Periksa cookies Instagram Anda.\`);
  }

  const igUsername = usernameMatch[1];
  console.log(\`  -> Instagram OK: @\${igUsername} (\${fullNameMatch?.[1] || igUsername})\`);

  const matchedAccount =
    approvedIg.find((a) => a.username.toLowerCase() === igUsername.toLowerCase()) || approvedIg[0];

  if (matchedAccount.username.toLowerCase() !== igUsername.toLowerCase()) {
    console.warn(
      \`  [PERINGATAN] Akun Instagram cookie (@\${igUsername}) berbeda dengan akun PR.Social (@\${matchedAccount.username})!\`
    );
  } else {
    console.log(\`  -> Cocok dengan akun PR.Social ID \${matchedAccount.id} (@\${matchedAccount.username})\`);
  }

  return { user, socialAccount: matchedAccount, igUsername };
}

async function fetchInstagramTasks(prCookieHeader) {
  const cab = await prFetch('/api/cabinet/tasks', prCookieHeader);
  if (!cab.ok || !cab.data?.ok) {
    throw new Error(\`Gagal memuat cabinet tasks: HTTP \${cab.status}\`);
  }

  const siteKinds = cab.data.site_kinds || {};
  const allRows = [];
  let page = 1;
  let pages = 1;

  while (page <= pages && page <= 10) {
    const list = await prFetch(\`/api/cabinet/tasks/list?sort=reward&p=\${page}&net=instagram\`, prCookieHeader);
    if (!list.ok || !list.data?.ok) break;
    const rows = list.data.list?.rows || [];
    allRows.push(...rows);
    pages = Math.max(1, Number(list.data.list?.pages || 1));
    page += 1;
  }

  const uniqueMap = new Map();
  for (const r of allRows) {
    if (r && r.id != null && !uniqueMap.has(r.id)) uniqueMap.set(r.id, r);
  }

  const filtered = Array.from(uniqueMap.values()).filter(
    (r) => r.platform === 'instagram' && ALLOWED_ACTIONS.has(r.action)
  );

  return {
    active: cab.data.active || null,
    cooldownSec: cab.data.cooldown_sec || 5,
    siteKinds,
    tasks: filtered,
  };
}

async function uploadScreenshot(prCookieHeader, orderId, jpegBuffer) {
  const hash = crypto.createHash('sha256').update(jpegBuffer).digest('hex');
  const form = new FormData();
  form.append('prepared', '1');
  form.append('orig_hash', hash);
  form.append('screenshot', new Blob([jpegBuffer], { type: 'image/jpeg' }), 'screenshot.jpg');

  const res = await fetch(\`https://pr.social/api/tasks/\${encodeURIComponent(String(orderId))}/submit\`, {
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
  return { ok: res.ok, status: res.status, data };
}

async function humanMoveAndClick(page, locator) {
  await locator.scrollIntoViewIfNeeded().catch(() => {});
  await sleep(randomBetween(300, 700));
  const box = await locator.boundingBox().catch(() => null);
  if (box && box.width > 0 && box.height > 0) {
    await page.mouse.move(randomBetween(100, 450), randomBetween(100, 400), { steps: randomBetween(4, 9) }).catch(() => {});
    const tx = box.x + box.width * (0.35 + Math.random() * 0.3);
    const ty = box.y + box.height * (0.35 + Math.random() * 0.3);
    await page.mouse.move(tx, ty, { steps: randomBetween(8, 16) }).catch(() => {});
    await sleep(randomBetween(180, 420));
    await page.mouse.click(tx, ty, { delay: randomBetween(45, 110) });
  } else {
    await locator.click({ timeout: 10000 });
  }
}

async function checkInstagramSafety(page) {
  const url = page.url();
  if (/\\/accounts\\/login/i.test(url)) {
    throw new Error('IG_LOGIN_REQUIRED: Sesi cookies Instagram kedaluwarsa.');
  }
  if (/\\/challenge|\\/accounts\\/suspended/i.test(url)) {
    throw new Error('IG_CHALLENGE_REQUIRED: Instagram meminta verifikasi keamanan.');
  }
  const hasLogin = await page.locator('input[name="username"]').count().catch(() => 0);
  if (hasLogin > 0) {
    throw new Error('IG_LOGIN_REQUIRED: Halaman login Instagram muncul.');
  }
  const bodyText = await page.locator('body').innerText().catch(() => '');
  if (/try again later|we restrict certain activity|action blocked|coba lagi nanti/i.test(bodyText)) {
    throw new Error('IG_ACTION_BLOCKED: Instagram membatasi aksi sementara. Hentikan bot.');
  }
  if (/confirm it'?s you|we suspect automated behavior/i.test(bodyText)) {
    throw new Error('IG_CHALLENGE_REQUIRED: Instagram mendeteksi aktivitas otomatis.');
  }
}

async function executeInstagramAction(page, taskInfo) {
  const action = taskInfo.action;
  const rawUrl = (taskInfo.target_url || '').trim();
  const handle = (taskInfo.target || '').trim().replace(/^@+/, '');
  const targetUrl = rawUrl
    ? (rawUrl.startsWith('http') ? rawUrl : \`https://\${rawUrl.replace(/^\\/+/, '')}\`)
    : handle
    ? \`https://www.instagram.com/\${handle}/\`
    : '';

  if (!targetUrl) {
    throw new Error('Target URL Instagram tidak tersedia.');
  }

  console.log(\`  -> Membuka Instagram: \${targetUrl} [\${action}]\`);
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(randomBetween(3200, 5000));
  await page.mouse.wheel(0, randomBetween(80, 220)).catch(() => {});
  await sleep(randomBetween(600, 1300));
  await checkInstagramSafety(page);

  if (action === 'follow') {
    const followBtn = page
      .locator('header button, main section button, button._aswp')
      .filter({ hasText: /^(Follow|Follow Back|Following|Requested|Ikuti|Ikuti Balik|Mengikuti|Diminta)$/i })
      .first();
    await followBtn.waitFor({ state: 'visible', timeout: 15000 });
    const beforeText = (await followBtn.innerText().catch(() => '')).trim();
    let afterText = beforeText;
    if (/^(follow|follow back|ikuti|ikuti balik)$/i.test(beforeText)) {
      await humanMoveAndClick(page, followBtn);
      for (let poll = 0; poll < 10; poll++) {
        await sleep(1000);
        await checkInstagramSafety(page);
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
        throw new Error(\`IG_ACTION_BLOCKED: Tombol Follow tidak berubah ke Following ("\${afterText}").\`);
      }
    }
    console.log(\`  -> Respon elemen Follow: "\${beforeText}" -> "\${afterText}"\`);
    return null;
  }

  if (action === 'like') {
    const mainUnlike = page
      .locator('svg[aria-label="Unlike"][width="24"], svg[aria-label="Batal Suka"][width="24"]')
      .first();
    const mainLike = page
      .locator('svg[aria-label="Like"][width="24"], svg[aria-label="Suka"][width="24"]')
      .first();
    if ((await mainUnlike.count()) === 0) {
      await mainLike.waitFor({ state: 'visible', timeout: 15000 });
      const clickTarget = mainLike.locator('xpath=ancestor::*[@role="button" or self::button][1]');
      await humanMoveAndClick(page, clickTarget);
      await sleep(randomBetween(2200, 3600));
    }
    return null;
  }

  if (action === 'comment' || action === 'comment_custom') {
    const commentText = (taskInfo.comment || '').trim();
    if (!commentText) {
      throw new Error('Teks komentar dari PR.Social kosong.');
    }
    const commentBox = page
      .locator('textarea[aria-label*="Add a comment" i], textarea[placeholder*="Add a comment" i], textarea[placeholder*="Tambahkan komentar" i]')
      .first();
    await commentBox.waitFor({ state: 'visible', timeout: 15000 });
    await humanMoveAndClick(page, commentBox);
    await sleep(randomBetween(500, 1000));
    for (const ch of commentText) {
      await page.keyboard.type(ch, { delay: randomBetween(45, 115) });
    }
    await sleep(randomBetween(900, 1700));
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
    return await page.screenshot({ type: 'jpeg', quality: 82 });
  }

  throw new Error(\`Aksi tidak didukung: \${action}\`);
}

async function run() {
  const prCookieHeader = toCookieHeader(PR_COOKIES_RAW, 'pr.social');
  const igCookieHeader = toCookieHeader(INSTAGRAM_COOKIES_RAW, 'instagram.com');

  const { socialAccount } = await verifyLogins(prCookieHeader, igCookieHeader);

  if (CHECK_ONLY) {
    const summary = await fetchInstagramTasks(prCookieHeader);
    console.log(\`[3/4] Tugas Instagram tersedia: \${summary.tasks.length}\`);
    for (const t of summary.tasks.slice(0, 15)) {
      console.log(\`  - #\${t.id} | \${t.action} | reward: $\${t.reward} | target: \${t.target || '-'}\`);
    }
    console.log('[4/4] Mode --check-only selesai.');
    return;
  }

  console.log('[3/4] Membuka browser Playwright Chromium (Stealth Mode)...');
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    headless: HEADLESS,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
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
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9,id;q=0.8' },
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en', 'id'] });
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
    window.chrome = { runtime: {}, loadTimes: () => ({}), csi: () => ({}) };
  });

  await context.addCookies([
    ...toPlaywrightCookies(PR_COOKIES_RAW, 'pr.social'),
    ...toPlaywrightCookies(INSTAGRAM_COOKIES_RAW, '.instagram.com'),
  ]);

  const page = await context.newPage();
  let completedCount = 0;
  const skippedUntil = new Map();

  try {
    while (MAX_TASKS === 0 || completedCount < MAX_TASKS) {
      const { active, tasks, cooldownSec, siteKinds } = await fetchInstagramTasks(prCookieHeader);

      if (active && active.platform !== 'instagram') {
        console.log(\`Ada tugas aktif non-Instagram (#\${active.order_id} \${active.platform}). Selesaikan manual terlebih dahulu.\`);
        break;
      }

      let currentOrder = null;

      if (active && active.platform === 'instagram' && ALLOWED_ACTIONS.has(active.action)) {
        console.log(\`Melanjutkan tugas Instagram aktif #\${active.order_id} (\${active.action})...\`);
        currentOrder = active;
      } else {
        const now = Date.now();
        const candidates = tasks
          .filter((t) => now >= (skippedUntil.get(t.id) || 0))
          .sort((a, b) => Number(b.left || 0) - Number(a.left || 0));

        if (candidates.length === 0) {
          const standbyMs = Math.min(30000, Math.max(5000, LOOP_DELAY_MS || 8000));
          console.log(\`Belum ada tugas Instagram tersedia. Menunggu terus & scan ulang dalam \${Math.round(standbyMs / 1000)} detik...\`);
          await sleep(standbyMs);
          continue;
        }

        let hitRateLimit = false;
        for (const next of candidates) {
          console.log(\`Mengambil tugas #\${next.id} [\${next.action}] (sisa slot: \${next.left}, reward: $\${next.reward})...\`);
          const startRes = await prFetch(\`/api/tasks/\${next.id}/start\`, prCookieHeader, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ social_account_id: socialAccount.id }),
          });

          if (startRes.ok && startRes.data?.ok) {
            currentOrder = {
              order_id: next.id,
              platform: 'instagram',
              action: next.action,
              target: next.target,
              target_url: startRes.data.target_url || startRes.data.task?.target_url,
              comment:
                startRes.data.completion?.assigned_comment ||
                startRes.data.comment ||
                startRes.data.task?.comment ||
                '',
              send_after: startRes.data.send_after,
              submit_after_sec: startRes.data.submit_after_sec || 5,
              site_check: Boolean(
                siteKinds[\`instagram:\${next.action}\`] ||
                  startRes.data.site_check ||
                  next.action === 'follow' ||
                  next.action === 'like'
              ),
            };
            break;
          }

          const code = startRes.data?.code || '';
          console.warn(\`  -> Gagal start #\${next.id}: \${code || startRes.status}\`, startRes.data?.error || '');

          if (code === 'COOLDOWN') {
            await sleep(((startRes.data?.wait_sec || cooldownSec || 5) + 1) * 1000);
            continue;
          }
          if (code === 'HOURLY_LIMIT' || code === 'IG_FIRST_FOLLOWS') {
            const waitSec = Math.max(30, Number(startRes.data?.wait_sec || 60) + 2);
            console.log(\`Batas sementara (\${code}), menunggu \${waitSec} detik lalu lanjut...\`);
            await sleep(waitSec * 1000);
            continue;
          }
          if (code === 'DAILY_LIMIT') {
            console.log('Batas harian PR.Social tercapai. Worker berhenti.');
            hitRateLimit = true;
            break;
          }
          if (code === 'SLOTS_TAKEN' || code === 'DRIP_COOLDOWN' || code === 'ALREADY_CLAIMED' || code === 'NOT_FOUND') {
            skippedUntil.set(next.id, Date.now() + 2 * 60 * 1000);
            continue;
          }
          skippedUntil.set(next.id, Date.now() + 60 * 1000);
        }

        if (hitRateLimit) break;
        if (!currentOrder) {
          const retryMs = Math.min(30000, Math.max(5000, LOOP_DELAY_MS || 8000));
          await sleep(retryMs);
          continue;
        }
      }

      let taskSucceeded = false;
      try {
        const shotBuffer = await executeInstagramAction(page, currentOrder);

        if (currentOrder.send_after) {
          const waitMs = Date.parse(currentOrder.send_after) - Date.now() + 1500;
          if (waitMs > 0) {
            console.log(\`  -> Menunggu timer verifikasi \${Math.ceil(waitMs / 1000)} detik...\`);
            await sleep(waitMs);
          }
        } else {
          await sleep(Math.max(4, currentOrder.submit_after_sec || 5) * 1000);
        }

        if (currentOrder.site_check) {
          let verified = false;
          for (let attempt = 1; attempt <= 4; attempt++) {
            const checkRes = await prFetch(
              \`/api/tasks/\${currentOrder.order_id}/api-check\`,
              prCookieHeader,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
              }
            );
            const d = checkRes.data || {};
            if (d.approved || d.code === 'queued') {
              console.log(\`  -> Sukses verifikasi #\${currentOrder.order_id}: \${d.approved ? 'APPROVED' : 'QUEUED'}\`);
              verified = true;
              break;
            }
            console.log(\`  -> Cek ke-\${attempt} belum selesai (\${d.code || checkRes.status}), tunggu...\`);
            await sleep(((d.wait || 8) + 1) * 1000);
          }
          if (!verified) {
            console.warn(\`  -> Membatalkan #\${currentOrder.order_id} karena verifikasi gagal. Lanjut tanpa jeda.\`);
            skippedUntil.set(currentOrder.order_id, Date.now() + 5 * 60 * 1000);
            await prFetch(\`/api/tasks/\${currentOrder.order_id}/cancel\`, prCookieHeader, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
            });
          } else {
            taskSucceeded = true;
          }
        } else if (shotBuffer) {
          const upRes = await uploadScreenshot(prCookieHeader, currentOrder.order_id, shotBuffer);
          if (upRes.ok && upRes.data?.ok !== false) {
            console.log(\`  -> Screenshot dikirim untuk review (#\${currentOrder.order_id}).\`);
            taskSucceeded = true;
          } else {
            console.warn(\`  -> Upload screenshot gagal (#\${currentOrder.order_id}), lanjut tanpa jeda:\`, upRes.data);
            skippedUntil.set(currentOrder.order_id, Date.now() + 5 * 60 * 1000);
          }
        }

        if (taskSucceeded) {
          completedCount += 1;
        }
      } catch (taskErr) {
        console.error(\`  -> Error pada tugas #\${currentOrder.order_id}: \${taskErr.message}\`);
        skippedUntil.set(currentOrder.order_id, Date.now() + 5 * 60 * 1000);
        await prFetch(\`/api/tasks/\${currentOrder.order_id}/cancel\`, prCookieHeader, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }).catch(() => {});
        if (/IG_CHALLENGE_REQUIRED|IG_ACTION_BLOCKED|IG_LOGIN_REQUIRED/i.test(taskErr.message)) {
          console.error('Berhenti otomatis demi keamanan akun Instagram.');
          break;
        }
      }

      if (taskSucceeded) {
        const jitterMs = randomBetween(500, 3000);
        const baseDelayMs = Math.min(30000, Math.max(5000, LOOP_DELAY_MS || 8000));
        const totalWaitMs = baseDelayMs + jitterMs;
        console.log(\`[4/4] Jeda anti-bot \${(totalWaitMs / 1000).toFixed(1)} detik sebelum tugas berikutnya...\`);
        await sleep(totalWaitMs);
      }
    }
  } finally {
    await browser.close();
    console.log(\`Selesai. Total tugas diproses: \${completedCount}\`);
  }
}

run().catch((err) => {
  console.error('FATAL:', err.message);
  process.exit(1);
});
`;
}
