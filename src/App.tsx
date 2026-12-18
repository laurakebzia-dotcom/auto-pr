import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Code2,
  Copy,
  Download,
  ExternalLink,
  History,
  KeyRound,
  ListChecks,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import type {
  ActiveTaskState,
  LoginCheckResponse,
  MyTaskHistoryRow,
  PrTaskItem,
} from './types';
import { generatePlaywrightWorkerScript } from './utils/scriptGenerator';

type TabId = 'session' | 'tasks' | 'script' | 'history';

const STORAGE_PR_KEY = 'pr_social_cookies_input';
const STORAGE_IG_KEY = 'instagram_cookies_input';

async function safeFetchJson<T = any>(
  url: string,
  init: RequestInit
): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
  const res = await fetch(url, init);
  const rawText = await res.text();
  const trimmed = rawText.trim();

  if (!trimmed) {
    return {
      ok: res.ok,
      status: res.status,
      data: null,
      error: res.ok ? undefined : `Server mengembalikan respons kosong (HTTP ${res.status}).`,
    };
  }

  if (trimmed.startsWith('<')) {
    return {
      ok: false,
      status: res.status,
      data: null,
      error: `Server mengembalikan halaman HTML bukan JSON (HTTP ${res.status}). Muat ulang halaman atau pastikan server Express berjalan.`,
    };
  }

  try {
    const parsed = JSON.parse(trimmed) as T & { error?: string; code?: string };
    return {
      ok: res.ok,
      status: res.status,
      data: parsed,
      error: parsed?.error,
    };
  } catch {
    return {
      ok: false,
      status: res.status,
      data: null,
      error: `Respons server bukan JSON valid (HTTP ${res.status}).`,
    };
  }
}

function formatPrSocialError(code?: string, fallback?: string): string {
  if (code === 'SLOTS_TAKEN' || code === 'DRIP_COOLDOWN' || code === 'ALREADY_CLAIMED') {
    return 'Semua slot tugas ini sudah diambil pekerja lain (SLOTS_TAKEN). Loop otomatis akan melewati dan mengambil tugas berikutnya.';
  }
  if (code === 'IG_ACCOUNT_PRIVATE') {
    return 'Akun Instagram Anda masih Private. Ubah ke akun Publik agar PR.Social dapat memverifikasi Follow/Like.';
  }
  if (code === 'IG_FIRST_FOLLOWS') {
    return 'Akun Instagram sedang dalam masa peninjauan awal PR.Social (IG_FIRST_FOLLOWS). Tunggu sesuai waktu yang diminta PR.Social.';
  }
  if (code === 'IG_CHALLENGE_REQUIRED' || code === 'IG_ACTION_BLOCKED' || code === 'IG_LOGIN_REQUIRED') {
    return fallback || 'Keamanan Instagram terpicu. Loop otomatis dihentikan sementara demi menjaga keamanan akun.';
  }
  if (code === 'COOLDOWN') {
    return 'Sedang dalam jeda cooldown PR.Social. Tunggu beberapa detik lalu lanjut otomatis.';
  }
  if (code === 'TASK_IN_PROGRESS') {
    return 'Masih ada tugas lain yang sedang aktif. Selesaikan atau batalkan tugas aktif terlebih dahulu.';
  }
  return fallback || code || 'Permintaan gagal diproses.';
}

function formatActionLabel(action: string): string {
  if (action === 'comment' || action === 'comment_custom') return 'Comment';
  if (action === 'follow') return 'Follow';
  if (action === 'like') return 'Like';
  return action;
}

function formatHistoryStatus(status: string): { label: string; tone: 'ok' | 'warn' | 'bad' | 'neutral' } {
  if (status === 'approved') return { label: 'Disetujui', tone: 'ok' };
  if (status === 'pending_review') return { label: 'Menunggu Review', tone: 'warn' };
  if (status === 'rejected') return { label: 'Ditolak', tone: 'bad' };
  if (status === 'in_progress') return { label: 'Berjalan', tone: 'warn' };
  return { label: status, tone: 'neutral' };
}

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('session');

  const [prCookies, setPrCookies] = useState<string>(() => {
    try {
      return localStorage.getItem(STORAGE_PR_KEY) || '';
    } catch {
      return '';
    }
  });
  const [instagramCookies, setInstagramCookies] = useState<string>(() => {
    try {
      return localStorage.getItem(STORAGE_IG_KEY) || '';
    } catch {
      return '';
    }
  });

  const [checkingLogin, setCheckingLogin] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginResult, setLoginResult] = useState<LoginCheckResponse | null>(null);

  const [loadingTasks, setLoadingTasks] = useState(false);
  const [tasksError, setTasksError] = useState<string | null>(null);
  const [tasks, setTasks] = useState<PrTaskItem[]>([]);
  const [activeTask, setActiveTask] = useState<ActiveTaskState | null>(null);
  const [totalInstagramTasks, setTotalInstagramTasks] = useState<number>(0);
  const [balance, setBalance] = useState<number | null>(null);

  // All Instagram actions enabled by default ("buat semua tugas full otomatis")
  const [filterActions, setFilterActions] = useState<{
    comment: boolean;
    follow: boolean;
    like: boolean;
  }>({
    comment: true,
    follow: true,
    like: true,
  });

  const [taskActionBusy, setTaskActionBusy] = useState<number | null>(null);
  const [taskActionFeedback, setTaskActionFeedback] = useState<{
    type: 'ok' | 'warn' | 'bad';
    message: string;
    logs?: string[];
  } | null>(null);

  const [autoRunning, setAutoRunning] = useState(false);
  const [loopDelaySec, setLoopDelaySec] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('ig_loop_delay_sec'));
      if (Number.isFinite(saved) && saved >= 5 && saved <= 30) return saved;
    } catch {
      // ignore
    }
    return 8;
  });
  const [countdownSec, setCountdownSec] = useState<number | null>(null);
  const [waitingForTasks, setWaitingForTasks] = useState(false);
  const autoStopRef = useRef(false);
  const [autoStats, setAutoStats] = useState({
    succeeded: 0,
    skipped: 0,
    failed: 0,
    reward: 0,
  });
  const [autoLogs, setAutoLogs] = useState<string[]>([]);

  const [historyRows, setHistoryRows] = useState<MyTaskHistoryRow[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [headless, setHeadless] = useState(false);
  const [delayMs, setDelayMs] = useState(8000);
  const [maxTasksPerRun, setMaxTasksPerRun] = useState(0);
  const [embedCookies, setEmbedCookies] = useState(false);
  const [copiedScript, setCopiedScript] = useState(false);

  useEffect(() => {
    try {
      if (prCookies) localStorage.setItem(STORAGE_PR_KEY, prCookies);
      else localStorage.removeItem(STORAGE_PR_KEY);
    } catch {
      // ignore
    }
  }, [prCookies]);

  useEffect(() => {
    try {
      if (instagramCookies) localStorage.setItem(STORAGE_IG_KEY, instagramCookies);
      else localStorage.removeItem(STORAGE_IG_KEY);
    } catch {
      // ignore
    }
  }, [instagramCookies]);

  useEffect(() => {
    try {
      localStorage.setItem('ig_loop_delay_sec', String(loopDelaySec));
    } catch {
      // ignore
    }
  }, [loopDelaySec]);

  const selectedActionsList = useMemo(() => {
    const arr: string[] = [];
    if (filterActions.follow) arr.push('follow');
    if (filterActions.like) arr.push('like');
    if (filterActions.comment) arr.push('comment', 'comment_custom');
    return arr;
  }, [filterActions]);

  const generatedScript = useMemo(
    () =>
      generatePlaywrightWorkerScript({
        actions: filterActions,
        headless,
        delayMs,
        maxTasksPerRun,
        embedCookies,
        prCookiesRaw: prCookies,
        instagramCookiesRaw: instagramCookies,
      }),
    [filterActions, headless, delayMs, maxTasksPerRun, embedCookies, prCookies, instagramCookies]
  );

  // Automatically verify login and load IG tasks when saved cookies exist or are pasted
  const didInitialAutoLoadRef = useRef(false);
  useEffect(() => {
    const hasPr = prCookies.trim().length > 10;
    if (!hasPr) return;

    const delay = didInitialAutoLoadRef.current ? 650 : 50;
    didInitialAutoLoadRef.current = true;

    const timer = setTimeout(() => {
      void handleFetchTasks();
      if (instagramCookies.trim().length > 10 && !loginResult) {
        void handleCheckLogin();
      }
    }, delay);

    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prCookies]);

  async function handleCheckLogin() {
    setCheckingLogin(true);
    setLoginError(null);
    try {
      const res = await safeFetchJson<LoginCheckResponse>('/api/check-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prCookies, instagramCookies }),
      });

      if (!res.ok || !res.data) {
        setLoginError(res.error || 'Gagal memeriksa login.');
        setLoginResult(null);
      } else {
        setLoginResult(res.data);
        if (res.data.prSocial?.user?.balance != null) {
          setBalance(Number(res.data.prSocial.user.balance));
        }
        if (res.data.prSocial?.authenticated) {
          void handleFetchTasks();
        }
      }
    } catch (err: any) {
      setLoginError(err?.message || 'Koneksi ke server gagal.');
    } finally {
      setCheckingLogin(false);
    }
  }

  async function handleFetchTasks(overrideActions?: string[]) {
    if (!prCookies.trim()) {
      setTasksError('Masukkan cookies PR.Social terlebih dahulu pada tab Cek Login & Cookies.');
      return;
    }
    setLoadingTasks(true);
    setTasksError(null);
    try {
      const res = await safeFetchJson<any>('/api/tasks/instagram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prCookies,
          actions: overrideActions ?? selectedActionsList,
        }),
      });
      if (!res.ok || !res.data?.ok) {
        setTasksError(res.error || res.data?.error || 'Gagal memuat daftar tugas Instagram.');
        setTasks([]);
      } else {
        const rawTasks: PrTaskItem[] = res.data.tasks || [];
        const dedupedTasks = Array.from(new Map(rawTasks.map((t) => [t.id, t])).values());
        setTasks(dedupedTasks);
        setTotalInstagramTasks(res.data.totalInstagram || dedupedTasks.length);
        setActiveTask(res.data.active || null);
        if (res.data.balance != null) setBalance(Number(res.data.balance));
      }
    } catch (err: any) {
      setTasksError(err?.message || 'Gagal menghubungi server.');
    } finally {
      setLoadingTasks(false);
    }
  }

  async function handleStartTask(task: PrTaskItem) {
    setTaskActionBusy(task.id);
    setTaskActionFeedback(null);
    const approvedAcc = loginResult?.prSocial?.instagramAccounts?.find(
      (a) => a.status === 'approved'
    );
    try {
      const res = await safeFetchJson<any>('/api/tasks/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prCookies,
          orderId: task.id,
          socialAccountId: approvedAcc?.id,
        }),
      });
      if (!res.ok || !res.data?.ok) {
        setTaskActionFeedback({
          type: 'bad',
          message: formatPrSocialError(res.data?.code, res.error || res.data?.error),
        });
      } else {
        setTaskActionFeedback({
          type: 'ok',
          message: `Tugas #${task.id} (${formatActionLabel(task.action)}) aktif. Jalankan aksi di Instagram atau gunakan Bot.`,
        });
        await handleFetchTasks();
      }
    } catch (err: any) {
      setTaskActionFeedback({ type: 'bad', message: err?.message || 'Gagal memulai tugas.' });
    } finally {
      setTaskActionBusy(null);
    }
  }

  async function handleExecuteTask(task?: PrTaskItem) {
    if (!instagramCookies.trim()) {
      setTaskActionFeedback({
        type: 'bad',
        message: 'Masukkan Cookies Instagram terlebih dahulu di tab Cek Login & Cookies.',
      });
      return;
    }
    const busyId = task ? task.id : -1;
    setTaskActionBusy(busyId);
    setTaskActionFeedback(null);
    const approvedAcc = loginResult?.prSocial?.instagramAccounts?.find(
      (a) => a.status === 'approved'
    );
    try {
      const res = await safeFetchJson<any>('/api/tasks/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prCookies,
          instagramCookies,
          orderId: task?.id,
          socialAccountId: approvedAcc?.id,
          actions: selectedActionsList,
          autoFallback: true,
        }),
      });
      const logs: string[] | undefined = res.data?.logs;
      if (!res.ok || !res.data?.ok) {
        setTaskActionFeedback({
          type:
            res.data?.code === 'IG_CHALLENGE_REQUIRED' ||
            res.data?.code === 'IG_ACTION_BLOCKED' ||
            res.data?.code === 'SLOTS_TAKEN'
              ? 'warn'
              : 'bad',
          message: formatPrSocialError(res.data?.code, res.error || res.data?.error),
          logs,
        });
      } else {
        setTaskActionFeedback({
          type: 'ok',
          message: `Tugas Instagram #${res.data?.orderId ?? task?.id ?? ''} (${formatActionLabel(res.data?.action || task?.action || '')}) selesai & terverifikasi.`,
          logs,
        });
      }
      await handleFetchTasks();
    } catch (err: any) {
      setTaskActionFeedback({
        type: 'bad',
        message: err?.message || 'Gagal menjalankan Playwright.',
      });
    } finally {
      setTaskActionBusy(null);
    }
  }

  function appendAutoLog(line: string) {
    const time = new Date().toLocaleTimeString('id-ID', { hour12: false });
    setAutoLogs((prev) => [`[${time}] ${line}`, ...prev].slice(0, 100));
  }

  async function sleepWithCountdown(seconds: number) {
    for (let s = seconds; s > 0 && !autoStopRef.current; s--) {
      setCountdownSec(s);
      await new Promise((r) => setTimeout(r, 1000));
    }
    setCountdownSec(null);
  }

  function handleStopAutoLoop() {
    autoStopRef.current = true;
    setCountdownSec(null);
    appendAutoLog('Permintaan berhenti diterima. Menghentikan loop setelah langkah aktif...');
  }

  async function handleStartAutoLoop() {
    if (!prCookies.trim() || !instagramCookies.trim()) {
      setActiveTab('session');
      setLoginError(
        'Masukkan Cookies PR.Social dan Cookies Instagram terlebih dahulu sebelum memulai Loop Otomatis.'
      );
      return;
    }

    setActiveTab('tasks');
    const activeActions =
      selectedActionsList.length > 0 ? selectedActionsList : ['follow', 'like', 'comment', 'comment_custom'];
    autoStopRef.current = false;
    setAutoRunning(true);
    setTaskActionFeedback(null);
    setAutoStats({ succeeded: 0, skipped: 0, failed: 0, reward: 0 });
    setAutoLogs([]);

    const approvedAcc = loginResult?.prSocial?.instagramAccounts?.find(
      (a) => a.status === 'approved'
    );
    const skippedUntil = new Map<number, number>();
    const safeDelaySec = Math.min(30, Math.max(5, Number(loopDelaySec) || 8));
    let isStandbyLogged = false;

    setWaitingForTasks(false);
    appendAutoLog(
      `Loop Otomatis Instagram dimulai (${activeActions.join(', ')}) | Jeda saat sukses: ${safeDelaySec}d + jitter acak | Standby otomatis jika kosong.`
    );
    void handleFetchTasks(activeActions);

    try {
      while (!autoStopRef.current) {
        const now = Date.now();
        const activeSkipIds: number[] = [];
        for (const [id, until] of skippedUntil.entries()) {
          if (now < until) activeSkipIds.push(id);
          else skippedUntil.delete(id);
        }

        const res = await safeFetchJson<any>('/api/tasks/execute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prCookies,
            instagramCookies,
            socialAccountId: approvedAcc?.id,
            actions: activeActions,
            skipOrderIds: activeSkipIds,
            autoFallback: true,
          }),
        });

        const returnedSkipped: number[] = Array.isArray(res.data?.skippedIds)
          ? res.data.skippedIds
          : [];
        if (returnedSkipped.length > 0) {
          const skipExpire = Date.now() + 2 * 60 * 1000;
          for (const sid of returnedSkipped) skippedUntil.set(Number(sid), skipExpire);
          setAutoStats((s) => ({ ...s, skipped: s.skipped + returnedSkipped.length }));
          appendAutoLog(
            `Skip ${returnedSkipped.length} tugas penuh/gagal sementara (${returnedSkipped.map((x) => `#${x}`).join(', ')})`
          );
        }

        const code = res.data?.code || '';

        if (code !== 'NO_TASKS' && res.data?.logs && Array.isArray(res.data.logs)) {
          isStandbyLogged = false;
          setWaitingForTasks(false);
          for (const l of res.data.logs) {
            appendAutoLog(l);
          }
        }

        if (res.ok && res.data?.ok) {
          isStandbyLogged = false;
          setWaitingForTasks(false);
          const rewardVal = Number(res.data.reward || 0);
          setAutoStats((s) => ({
            ...s,
            succeeded: s.succeeded + 1,
            reward: s.reward + rewardVal,
          }));
          appendAutoLog(
            `Sukses #${res.data.orderId} (${res.data.action}) +$${rewardVal.toFixed(4)}.`
          );
          await handleFetchTasks(activeActions);

          if (autoStopRef.current) break;
          const jitterSec = Math.floor(Math.random() * 4) + 1;
          const waitTotal = safeDelaySec + jitterSec;
          appendAutoLog(`Jeda aman anti-bot ${waitTotal} detik (${safeDelaySec}d + ${jitterSec}d acak)...`);
          await sleepWithCountdown(waitTotal);
          continue;
        }

        if (res.data?.orderId) {
          skippedUntil.set(Number(res.data.orderId), Date.now() + 3 * 60 * 1000);
        }

        if (code === 'COOLDOWN') {
          setWaitingForTasks(true);
          const waitSec = Math.max(5, Number(res.data?.waitSec || 5) + 1);
          appendAutoLog(`Cooldown PR.Social, menunggu ${waitSec} detik...`);
          await sleepWithCountdown(waitSec);
          continue;
        }
        if (code === 'SLOTS_TAKEN' || code === 'DRIP_COOLDOWN' || code === 'ALREADY_CLAIMED') {
          appendAutoLog('Tugas penuh (SLOTS_TAKEN), langsung lanjut ke tugas berikutnya...');
          continue;
        }
        if (code === 'NO_TASKS') {
          setWaitingForTasks(true);
          if (!isStandbyLogged) {
            appendAutoLog(
              `Belum ada tugas Instagram tersedia. Menunggu terus & memindai ulang setiap ${safeDelaySec} detik hingga tugas muncul...`
            );
            isStandbyLogged = true;
          }
          void handleFetchTasks(activeActions);
          await sleepWithCountdown(safeDelaySec);
          continue;
        }
        if (code === 'HOURLY_LIMIT' || code === 'IG_FIRST_FOLLOWS') {
          setWaitingForTasks(true);
          const waitSec = Math.max(30, Number(res.data?.waitSec || 60) + 2);
          appendAutoLog(`Batas sementara PR.Social (${code}). Menunggu ${waitSec} detik sebelum lanjut otomatis...`);
          await sleepWithCountdown(waitSec);
          continue;
        }
        if (code === 'PR_NETWORK_ERROR' || res.status >= 502) {
          setWaitingForTasks(true);
          appendAutoLog(`Koneksi PR.Social sedang lambat. Mencoba ulang dalam ${safeDelaySec} detik...`);
          await sleepWithCountdown(safeDelaySec);
          continue;
        }
        if (
          code === 'PR_LOGIN_REQUIRED' ||
          code === 'IG_CHALLENGE_REQUIRED' ||
          code === 'IG_ACTION_BLOCKED' ||
          code === 'IG_LOGIN_REQUIRED'
        ) {
          setAutoStats((s) => ({ ...s, failed: s.failed + 1 }));
          appendAutoLog(`PERLU PERHATIAN (${code}): ${res.data?.error || code}. Loop dihentikan otomatis!`);
          break;
        }
        if (code === 'DAILY_LIMIT') {
          appendAutoLog(`Batas harian PR.Social tercapai (${code}): ${res.data?.error || 'Berhenti.'}`);
          break;
        }

        setAutoStats((s) => ({ ...s, failed: s.failed + 1 }));
        appendAutoLog(
          `Gagal (${code || res.status}), langsung lanjut ke berikutnya tanpa jeda: ${res.error || res.data?.error || 'Error tidak dikenal'}`
        );
      }
    } finally {
      setAutoRunning(false);
      setWaitingForTasks(false);
      setCountdownSec(null);
      autoStopRef.current = false;
      await safeFetchJson('/api/runner/close', { method: 'POST' }).catch(() => {});
      appendAutoLog('Loop Otomatis Instagram dihentikan & sesi browser ditutup aman.');
    }
  }

  async function handleApiCheck(orderId: number) {
    setTaskActionBusy(orderId);
    setTaskActionFeedback(null);
    try {
      const res = await safeFetchJson<any>('/api/tasks/api-check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prCookies, orderId }),
      });
      const data = res.data || {};
      if (data.approved) {
        setTaskActionFeedback({
          type: 'ok',
          message: `Tugas #${orderId} terverifikasi dan reward masuk ke saldo.`,
        });
        await handleFetchTasks();
      } else if (data.code === 'queued') {
        setTaskActionFeedback({
          type: 'warn',
          message: `Tugas #${orderId} masuk antrean pengecekan otomatis.`,
        });
        await handleFetchTasks();
      } else {
        setTaskActionFeedback({
          type: 'warn',
          message: `Status pengecekan #${orderId}: ${data.code || res.error || 'Belum ditemukan, coba beberapa detik lagi.'}`,
        });
      }
    } catch (err: any) {
      setTaskActionFeedback({ type: 'bad', message: err?.message || 'Gagal memeriksa tugas.' });
    } finally {
      setTaskActionBusy(null);
    }
  }

  async function handleCancelTask(orderId: number) {
    setTaskActionBusy(orderId);
    setTaskActionFeedback(null);
    try {
      const res = await safeFetchJson<any>('/api/tasks/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prCookies, orderId }),
      });
      if (res.ok && res.data?.ok !== false) {
        setTaskActionFeedback({
          type: 'ok',
          message: `Tugas #${orderId} dibatalkan.`,
        });
        await handleFetchTasks();
      } else {
        setTaskActionFeedback({
          type: 'bad',
          message: `Gagal membatalkan #${orderId}: ${res.error || res.data?.code || res.status}`,
        });
      }
    } catch (err: any) {
      setTaskActionFeedback({ type: 'bad', message: err?.message || 'Gagal membatalkan tugas.' });
    } finally {
      setTaskActionBusy(null);
    }
  }

  async function handleFetchHistory() {
    if (!prCookies.trim()) {
      setHistoryError('Masukkan cookies PR.Social terlebih dahulu.');
      return;
    }
    setLoadingHistory(true);
    setHistoryError(null);
    try {
      const res = await safeFetchJson<any>('/api/tasks/my-history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prCookies }),
      });
      if (!res.ok || !res.data?.ok) {
        setHistoryError(res.error || 'Gagal memuat riwayat tugas Instagram.');
      } else {
        const rawRows: MyTaskHistoryRow[] = res.data.rows || [];
        const dedupedRows = Array.from(new Map(rawRows.map((r) => [r.id, r])).values());
        setHistoryRows(dedupedRows);
      }
    } catch (err: any) {
      setHistoryError(err?.message || 'Gagal menghubungi server.');
    } finally {
      setLoadingHistory(false);
    }
  }

  function handleFileUpload(
    event: React.ChangeEvent<HTMLInputElement>,
    setter: (val: string) => void
  ) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setter(reader.result);
      }
    };
    reader.readAsText(file);
    event.target.value = '';
  }

  function downloadFile(filename: string, content: string, mime = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleCopyScript() {
    try {
      await navigator.clipboard.writeText(generatedScript);
      setCopiedScript(true);
      setTimeout(() => setCopiedScript(false), 2000);
    } catch {
      // Fallback ignored
    }
  }

  function handleClearCookies() {
    setPrCookies('');
    setInstagramCookies('');
    setLoginResult(null);
    setLoginError(null);
    setTasks([]);
    setHistoryRows([]);
  }

  const navItems: Array<{ id: TabId; label: string; icon: React.ReactNode }> = [
    { id: 'session', label: 'Cek Login & Cookies', icon: <KeyRound className="h-4 w-4" /> },
    { id: 'tasks', label: 'Antrean Tugas Instagram', icon: <ListChecks className="h-4 w-4" /> },
    { id: 'script', label: 'Script Otomasi', icon: <Code2 className="h-4 w-4" /> },
    { id: 'history', label: 'Riwayat My Tasks', icon: <History className="h-4 w-4" /> },
  ];

  const activeBreadcrumb =
    navItems.find((n) => n.id === activeTab)?.label ?? 'Cek Login & Cookies';

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col lg:flex-row">
      {/* Sidebar */}
      <aside className="w-full lg:w-64 shrink-0 bg-white border-b lg:border-b-0 lg:border-r border-slate-200 flex flex-col justify-between">
        <div>
          <div className="px-6 py-5 border-b border-slate-200">
            <span className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
              PR.Social IG Runner
            </span>
          </div>

          <nav className="p-3 flex lg:flex-col gap-1 overflow-x-auto">
            {navItems.map((item) => {
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setActiveTab(item.id);
                    if (item.id === 'tasks' && prCookies.trim() && !loadingTasks) {
                      void handleFetchTasks();
                    }
                    if (item.id === 'history' && historyRows.length === 0 && prCookies.trim()) {
                      void handleFetchHistory();
                    }
                  }}
                  className={`flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    isActive
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="hidden lg:block p-5 border-t border-slate-200 text-xs text-slate-500 space-y-2">
          <div className="flex items-center justify-between">
            <span>Platform</span>
            <span className="font-medium text-slate-800">Instagram Only</span>
          </div>
          <div className="flex items-center justify-between">
            <span>Jeda Aman</span>
            <span className="font-mono tabular-nums font-medium text-slate-800">
              {loopDelaySec}d + Jitter
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>Aksi Otomatis</span>
            <span className="font-medium text-slate-800">Follow · Like · Comment</span>
          </div>
          {balance != null && (
            <div className="flex items-center justify-between pt-1 border-t border-slate-100">
              <span>Saldo PR.Social</span>
              <span className="font-mono tabular-nums font-semibold text-slate-900">
                ${balance.toFixed(4)}
              </span>
            </div>
          )}
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="bg-white border-b border-slate-200 px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2 text-sm text-slate-500 min-w-0">
            <span className="whitespace-nowrap">PR.Social</span>
            <span aria-hidden="true">/</span>
            <span className="whitespace-nowrap">Instagram</span>
            <span aria-hidden="true">/</span>
            <span className="font-medium text-slate-900 truncate">{activeBreadcrumb}</span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {/* Persistent One-Button Continuous Loop Control */}
            {autoRunning ? (
              <button
                type="button"
                onClick={handleStopAutoLoop}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-red-600 text-white text-xs font-medium hover:bg-red-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Square className="h-3.5 w-3.5" />
                <span>
                  Hentikan Loop {countdownSec !== null ? `(Jeda ${countdownSec}d)` : ''}
                </span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStartAutoLoop}
                disabled={taskActionBusy !== null}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-emerald-700 text-white text-xs font-medium hover:bg-emerald-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Bot className="h-3.5 w-3.5" />
                <span>Loop Otomatis (Jeda {loopDelaySec}d)</span>
              </button>
            )}

            {activeTab === 'tasks' ? (
              <button
                type="button"
                onClick={() => void handleFetchTasks()}
                disabled={loadingTasks}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {loadingTasks ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                <span>Muat Tugas IG</span>
              </button>
            ) : activeTab === 'history' ? (
              <button
                type="button"
                onClick={handleFetchHistory}
                disabled={loadingHistory}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {loadingHistory ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                <span>Segarkan Riwayat</span>
              </button>
            ) : activeTab === 'script' ? (
              <button
                type="button"
                onClick={() => downloadFile('pr-instagram-worker.mjs', generatedScript, 'text/javascript')}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Unduh Worker .mjs</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleCheckLogin}
                disabled={checkingLogin}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {checkingLogin ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5" />
                )}
                <span>Cek Login Sekarang</span>
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 p-6 lg:p-8 max-w-6xl w-full mx-auto space-y-6">
          {activeTab === 'session' && (
            <div className="space-y-6">
              <div>
                <h1 className="font-display text-2xl font-semibold text-slate-900 tracking-tight">
                  Verifikasi Login Cookies PR.Social & Instagram
                </h1>
                <p className="mt-1 text-sm text-slate-600 max-w-2xl">
                  Tempel array JSON cookies dari browser untuk memeriksa sesi PR.Social dan Instagram, lalu klik satu tombol Loop Otomatis untuk menjalankan seluruh tugas secara aman.
                </p>
              </div>

              {loginError && (
                <div className="p-4 bg-white border border-red-200 rounded-xl flex items-start gap-3 text-sm text-red-700">
                  <XCircle className="h-5 w-5 text-red-600 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-medium">Pemeriksaan Gagal</div>
                    <div className="mt-0.5 text-red-600">{loginError}</div>
                  </div>
                </div>
              )}

              {loginResult && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold text-slate-900">PR.Social</span>
                      {loginResult.prSocial.authenticated ? (
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                          <span>Login Berhasil</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700">
                          <XCircle className="h-4 w-4 text-red-600" />
                          <span>Gagal Login</span>
                        </span>
                      )}
                    </div>

                    {loginResult.prSocial.authenticated && loginResult.prSocial.user ? (
                      <div className="pt-2 border-t border-slate-100 space-y-2 text-sm">
                        <div className="flex justify-between">
                          <span className="text-slate-500">Username / Email</span>
                          <span className="font-medium text-slate-900">
                            {loginResult.prSocial.user.username} · {loginResult.prSocial.user.email}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">Saldo Akun</span>
                          <span className="font-mono tabular-nums font-semibold text-slate-900">
                            ${Number(loginResult.prSocial.user.balance).toFixed(4)}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">Instagram Tertaut</span>
                          <span className="font-mono text-slate-900">
                            {loginResult.prSocial.instagramAccounts.length > 0
                              ? loginResult.prSocial.instagramAccounts
                                  .map((a) => `@${a.username} (${a.status})`)
                                  .join(', ')
                              : 'Belum ada'}
                          </span>
                        </div>
                        {loginResult.prSocial.todayStats && (
                          <div className="flex justify-between">
                            <span className="text-slate-500">Capaian Hari Ini</span>
                            <span className="font-mono tabular-nums text-slate-900">
                              {loginResult.prSocial.todayStats.tasks} tugas · $
                              {Number(loginResult.prSocial.todayStats.sum).toFixed(4)}
                            </span>
                          </div>
                        )}
                      </div>
                    ) : (
                      <p className="text-xs text-red-600 pt-2 border-t border-slate-100">
                        {loginResult.prSocial.error}
                      </p>
                    )}
                  </div>

                  <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold text-slate-900">Instagram</span>
                      {loginResult.instagram.authenticated ? (
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                          <span>Login Berhasil</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700">
                          <XCircle className="h-4 w-4 text-red-600" />
                          <span>Gagal Login</span>
                        </span>
                      )}
                    </div>

                    {loginResult.instagram.authenticated && loginResult.instagram.account ? (
                      <div className="pt-2 border-t border-slate-100 space-y-2 text-sm">
                        <div className="flex justify-between">
                          <span className="text-slate-500">Akun Instagram</span>
                          <span className="font-medium text-slate-900">
                            @{loginResult.instagram.account.username} · {loginResult.instagram.account.full_name}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">User ID</span>
                          <span className="font-mono tabular-nums text-slate-700">
                            {loginResult.instagram.account.user_id_str}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">Kecocokan PR.Social</span>
                          {loginResult.accountsMatch ? (
                            <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                              <span>Cocok & Approved</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-700">
                              <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />
                              <span>Tidak cocok dengan akun tertaut</span>
                            </span>
                          )}
                        </div>
                      </div>
                    ) : (
                      <p className="text-xs text-red-600 pt-2 border-t border-slate-100">
                        {loginResult.instagram.error}
                      </p>
                    )}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h2 className="text-sm font-semibold text-slate-900">
                        Cookies PR.Social (pr.social/my-tasks)
                      </h2>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Wajib berisi cookie <code className="font-mono text-slate-700">token</code> dan{' '}
                        <code className="font-mono text-slate-700">door</code>.
                      </p>
                    </div>
                    <label className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-200 rounded-lg text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0">
                      <Upload className="h-3.5 w-3.5" />
                      <span>Muat JSON</span>
                      <input
                        type="file"
                        accept=".json,application/json"
                        className="hidden"
                        onChange={(e) => handleFileUpload(e, setPrCookies)}
                      />
                    </label>
                  </div>

                  <textarea
                    value={prCookies}
                    onChange={(e) => setPrCookies(e.target.value)}
                    rows={9}
                    spellCheck={false}
                    placeholder='[{"domain": "pr.social", "name": "token", "value": "..."}]'
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-slate-900 focus:bg-white"
                  />
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h2 className="text-sm font-semibold text-slate-900">
                        Cookies Instagram (instagram.com)
                      </h2>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Wajib berisi <code className="font-mono text-slate-700">sessionid</code>,{' '}
                        <code className="font-mono text-slate-700">csrftoken</code>, dan{' '}
                        <code className="font-mono text-slate-700">ds_user_id</code>.
                      </p>
                    </div>
                    <label className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-200 rounded-lg text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0">
                      <Upload className="h-3.5 w-3.5" />
                      <span>Muat JSON</span>
                      <input
                        type="file"
                        accept=".json,application/json"
                        className="hidden"
                        onChange={(e) => handleFileUpload(e, setInstagramCookies)}
                      />
                    </label>
                  </div>

                  <textarea
                    value={instagramCookies}
                    onChange={(e) => setInstagramCookies(e.target.value)}
                    rows={9}
                    spellCheck={false}
                    placeholder='[{"domain": ".instagram.com", "name": "sessionid", "value": "..."}]'
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-slate-900 focus:bg-white"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <button
                  type="button"
                  onClick={handleClearCookies}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Bersihkan Cookies</span>
                </button>

                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={handleCheckLogin}
                    disabled={checkingLogin}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer"
                  >
                    {checkingLogin ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-3.5 w-3.5" />
                    )}
                    <span>Verifikasi Login PR.Social & Instagram</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleStartAutoLoop}
                    disabled={autoRunning}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-emerald-700 text-white text-xs font-medium hover:bg-emerald-800 disabled:opacity-50 transition-colors cursor-pointer"
                  >
                    <Bot className="h-3.5 w-3.5" />
                    <span>Jalankan Loop Otomatis (Jeda {loopDelaySec}d)</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'tasks' && (
            <div className="space-y-6">
              <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
                <div>
                  <h1 className="font-display text-2xl font-semibold text-slate-900 tracking-tight">
                    Loop Otomatis & Antrean Tugas Instagram
                  </h1>
                  <p className="mt-1 text-sm text-slate-600">
                    Menjalankan seluruh tugas Instagram (Follow, Like, Comment) penuh otomatis dengan satu tombol, jeda custom 5–30 detik (default 8 detik) saat sukses, serta langsung lanjut jika gagal.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-3 self-start">
                  <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
                    {(
                      [
                        { key: 'follow', label: 'Follow' },
                        { key: 'like', label: 'Like' },
                        { key: 'comment', label: 'Comment' },
                      ] as const
                    ).map((item) => {
                      const active = filterActions[item.key];
                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() => {
                            const next = { ...filterActions, [item.key]: !filterActions[item.key] };
                            setFilterActions(next);
                            if (prCookies.trim() && !autoRunning) {
                              const nextActions: string[] = [];
                              if (next.follow) nextActions.push('follow');
                              if (next.like) nextActions.push('like');
                              if (next.comment) nextActions.push('comment', 'comment_custom');
                              void handleFetchTasks(nextActions);
                            }
                          }}
                          className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            active
                              ? 'bg-white text-slate-900 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>

                  <div className="inline-flex items-center gap-2 px-3 py-1.5 bg-white border border-slate-200 rounded-lg text-xs text-slate-700">
                    <Clock className="h-3.5 w-3.5 text-slate-500 shrink-0" />
                    <span className="whitespace-nowrap">Jeda (5–30d):</span>
                    <input
                      type="range"
                      min={5}
                      max={30}
                      step={1}
                      value={loopDelaySec}
                      disabled={autoRunning}
                      onChange={(e) => {
                        const v = Math.min(30, Math.max(5, Number(e.target.value) || 8));
                        setLoopDelaySec(v);
                        setDelayMs(v * 1000);
                      }}
                      className="w-20 accent-slate-900 cursor-pointer"
                    />
                    <input
                      type="number"
                      min={5}
                      max={30}
                      value={loopDelaySec}
                      disabled={autoRunning}
                      onChange={(e) => {
                        const raw = Number(e.target.value);
                        if (!Number.isFinite(raw)) return;
                        setLoopDelaySec(raw);
                      }}
                      onBlur={() => {
                        const clamped = Math.min(30, Math.max(5, Number(loopDelaySec) || 8));
                        setLoopDelaySec(clamped);
                        setDelayMs(clamped * 1000);
                      }}
                      className="w-10 font-mono tabular-nums text-right text-slate-900 focus:outline-none"
                    />
                    <span>d</span>
                  </div>

                  {autoRunning ? (
                    <button
                      type="button"
                      onClick={handleStopAutoLoop}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-red-600 text-white text-xs font-medium hover:bg-red-700 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Square className="h-3.5 w-3.5" />
                      <span>Hentikan Loop</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleStartAutoLoop}
                      disabled={taskActionBusy !== null}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-700 text-white text-xs font-medium hover:bg-emerald-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Bot className="h-3.5 w-3.5" />
                      <span>Mulai Loop Otomatis</span>
                    </button>
                  )}
                </div>
              </div>

              {(autoRunning || autoLogs.length > 0) && (
                <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                      {autoRunning && <Loader2 className="h-4 w-4 animate-spin text-emerald-700" />}
                      <span>
                        {autoRunning
                          ? waitingForTasks
                            ? countdownSec !== null
                              ? `Menunggu Tugas Baru · Scan ulang dalam ${countdownSec} detik...`
                              : 'Menunggu Tugas Instagram Baru...'
                            : countdownSec !== null
                            ? `Jeda Sukses: ${countdownSec} detik tersisa...`
                            : 'Loop Otomatis Playwright Instagram Sedang Berjalan...'
                          : 'Ringkasan Loop Otomatis Instagram'}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 font-mono tabular-nums">
                      <span>
                        Sukses: <strong className="text-emerald-700">{autoStats.succeeded}</strong>
                      </span>
                      <span>
                        Skip (Full): <strong className="text-amber-700">{autoStats.skipped}</strong>
                      </span>
                      <span>
                        Gagal: <strong className="text-red-700">{autoStats.failed}</strong>
                      </span>
                      <span>
                        Estimasi Reward:{' '}
                        <strong className="text-slate-900">${autoStats.reward.toFixed(4)}</strong>
                      </span>
                    </div>
                  </div>

                  {autoLogs.length > 0 && (
                    <pre className="p-3 bg-slate-900 text-slate-100 rounded-lg text-xs font-mono overflow-x-auto max-h-60 leading-relaxed">
                      {autoLogs.join('\n')}
                    </pre>
                  )}
                </div>
              )}

              {taskActionFeedback && (
                <div
                  className={`p-4 rounded-xl border bg-white text-sm space-y-2 ${
                    taskActionFeedback.type === 'ok'
                      ? 'border-emerald-200 text-emerald-800'
                      : taskActionFeedback.type === 'warn'
                      ? 'border-amber-200 text-amber-800'
                      : 'border-red-200 text-red-800'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    {taskActionFeedback.type === 'ok' ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0 mt-0.5" />
                    ) : taskActionFeedback.type === 'warn' ? (
                      <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                    ) : (
                      <XCircle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
                    )}
                    <span>{taskActionFeedback.message}</span>
                  </div>
                  {taskActionFeedback.logs && taskActionFeedback.logs.length > 0 && (
                    <pre className="mt-2 p-3 bg-slate-900 text-slate-100 rounded-lg text-xs font-mono overflow-x-auto">
                      {taskActionFeedback.logs.join('\n')}
                    </pre>
                  )}
                </div>
              )}

              {activeTask && (
                <div className="bg-white border border-slate-300 rounded-xl p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="text-xs text-slate-500">
                        Tugas Aktif · Order #{activeTask.order_id} · {activeTask.platform} ·{' '}
                        {formatActionLabel(activeTask.action)}
                      </div>
                      <h2 className="text-base font-semibold text-slate-900 mt-0.5">
                        {activeTask.label} {activeTask.target ? `(${activeTask.target})` : ''}
                      </h2>
                    </div>

                    <div className="flex items-center gap-2">
                      {activeTask.target_url && (
                        <a
                          href={
                            activeTask.target_url.startsWith('http')
                              ? activeTask.target_url
                              : `https://${activeTask.target_url}`
                          }
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          <span>Buka Target</span>
                        </a>
                      )}
                      {activeTask.site_check && (
                        <button
                          type="button"
                          onClick={() => handleApiCheck(activeTask.order_id)}
                          disabled={taskActionBusy === activeTask.order_id}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          <span>Verifikasi API</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleCancelTask(activeTask.order_id)}
                        disabled={taskActionBusy === activeTask.order_id}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-200 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <span>Batalkan</span>
                      </button>
                    </div>
                  </div>

                  {activeTask.comment && (
                    <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-xs">
                      <span className="text-slate-500 block mb-1">Teks Komentar Wajib:</span>
                      <span className="font-mono text-slate-900">{activeTask.comment}</span>
                    </div>
                  )}
                </div>
              )}

              {tasksError && (
                <div className="p-4 bg-white border border-red-200 rounded-xl text-sm text-red-700 flex items-center gap-2.5">
                  <XCircle className="h-4 w-4 text-red-600 shrink-0" />
                  <span>{tasksError}</span>
                </div>
              )}

              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between text-xs text-slate-500">
                  <span>
                    Menampilkan <strong className="text-slate-900 tabular-nums">{tasks.length}</strong>{' '}
                    dari <strong className="text-slate-900 tabular-nums">{totalInstagramTasks}</strong>{' '}
                    tugas Instagram
                  </span>
                  <span>Urutan: Reward Tertinggi</span>
                </div>

                {loadingTasks ? (
                  <div className="p-6 space-y-3">
                    {[1, 2, 3, 4].map((row) => (
                      <div key={row} className="h-10 bg-slate-100 rounded animate-pulse" />
                    ))}
                  </div>
                ) : tasks.length === 0 ? (
                  <div className="p-10 text-center space-y-3">
                    <p className="text-sm text-slate-600">
                      Belum ada tugas Instagram yang dimuat atau filter tidak cocok.
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleFetchTasks()}
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 cursor-pointer"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>Muat Ulang Antrean</span>
                    </button>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-sm">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                          <th className="py-2.5 px-4">Order ID</th>
                          <th className="py-2.5 px-4">Aksi</th>
                          <th className="py-2.5 px-4">Target</th>
                          <th className="py-2.5 px-4">Metode Cek</th>
                          <th className="py-2.5 px-4 text-right">Sisa Slot</th>
                          <th className="py-2.5 px-4 text-right">Reward</th>
                          <th className="py-2.5 px-4 text-right">Tindakan</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {tasks.map((task, idx) => (
                          <tr key={`${task.id}-${idx}`} className="hover:bg-slate-50/80 transition-colors">
                            <td className="py-2.5 px-4 font-mono tabular-nums text-xs text-slate-600">
                              #{task.id}
                            </td>
                            <td className="py-2.5 px-4 font-medium text-slate-900 whitespace-nowrap">
                              {formatActionLabel(task.action)}
                            </td>
                            <td className="py-2.5 px-4 text-slate-700 font-mono text-xs">
                              {task.target || 'Postingan Instagram'}
                            </td>
                            <td className="py-2.5 px-4 text-xs text-slate-600 whitespace-nowrap">
                              {task.verificationMode === 'api-check'
                                ? 'Otomatis (API Check)'
                                : 'Upload Screenshot'}
                            </td>
                            <td className="py-2.5 px-4 text-right font-mono tabular-nums text-xs text-slate-600">
                              {task.left}
                            </td>
                            <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-emerald-700">
                              ${task.reward.toFixed(4)}
                            </td>
                            <td className="py-2.5 px-4 text-right">
                              <div className="inline-flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => handleStartTask(task)}
                                  disabled={taskActionBusy === task.id || autoRunning}
                                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-200 bg-white text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                                >
                                  <Play className="h-3 w-3" />
                                  <span>Mulai</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleExecuteTask(task)}
                                  disabled={taskActionBusy === task.id || autoRunning}
                                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                                >
                                  {taskActionBusy === task.id ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <Bot className="h-3 w-3" />
                                  )}
                                  <span>Jalankan</span>
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {activeTab === 'script' && (
            <div className="space-y-6">
              <div>
                <h1 className="font-display text-2xl font-semibold text-slate-900 tracking-tight">
                  Script Worker Instagram (Playwright Node.js)
                </h1>
                <p className="mt-1 text-sm text-slate-600 max-w-3xl">
                  Script ini menjalankan loop otomatis PR.Social untuk semua tugas Instagram{' '}
                  <strong>Follow, Like, dan Comment</strong> dengan jeda custom 5–30 detik (default 8 detik) + jitter acak saat sukses, satu sesi browser persisten, gerakan kursor manusiawi, serta penghentian otomatis jika muncul challenge Instagram.
                </p>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl p-5 grid grid-cols-1 md:grid-cols-4 gap-5">
                <div>
                  <span className="block text-xs font-medium text-slate-700 mb-2">
                    Jenis Tugas Instagram
                  </span>
                  <div className="space-y-1.5 text-sm">
                    {(
                      [
                        { key: 'follow', label: 'Follow Akun' },
                        { key: 'like', label: 'Like Postingan' },
                        { key: 'comment', label: 'Comment / Custom' },
                      ] as const
                    ).map((opt) => (
                      <label key={opt.key} className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={filterActions[opt.key]}
                          onChange={(e) =>
                            setFilterActions((prev) => ({
                              ...prev,
                              [opt.key]: e.target.checked,
                            }))
                          }
                          className="rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                        />
                        <span className="text-xs text-slate-800">{opt.label}</span>
                      </label>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-2">
                    Jeda Antar Tugas (5000–30000 ms)
                  </label>
                  <input
                    type="number"
                    min={5000}
                    max={30000}
                    step={1000}
                    value={delayMs}
                    onChange={(e) => {
                      const v = Math.min(30000, Math.max(5000, Number(e.target.value) || 8000));
                      setDelayMs(v);
                      setLoopDelaySec(Math.round(v / 1000));
                    }}
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-2">
                    Maks. Tugas (0 = Loop Terus)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={1000}
                    value={maxTasksPerRun}
                    onChange={(e) => setMaxTasksPerRun(Math.max(0, Number(e.target.value) || 0))}
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900"
                  />
                </div>

                <div className="space-y-2.5">
                  <span className="block text-xs font-medium text-slate-700">Opsi Eksekusi</span>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={headless}
                      onChange={(e) => setHeadless(e.target.checked)}
                      className="rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                    />
                    <span className="text-xs text-slate-800">Mode Headless (tanpa jendela)</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={embedCookies}
                      onChange={(e) => setEmbedCookies(e.target.checked)}
                      className="rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                    />
                    <span className="text-xs text-slate-800">
                      Tanam cookies input ke dalam file .mjs
                    </span>
                  </label>
                </div>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="text-sm font-semibold text-slate-900">
                    Perintah Terminal Instalasi & Menjalankan Worker
                  </div>
                  <code className="block font-mono text-xs text-slate-600">
                    npm init -y && npm install playwright && npx playwright install chromium && node pr-instagram-worker.mjs --headful
                  </code>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {!embedCookies && prCookies.trim() && instagramCookies.trim() && (
                    <button
                      type="button"
                      onClick={() => {
                        downloadFile('cookies-pr.json', prCookies, 'application/json');
                        downloadFile('cookies-instagram.json', instagramCookies, 'application/json');
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>Unduh JSON Cookies</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleCopyScript}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap"
                  >
                    {copiedScript ? (
                      <Check className="h-3.5 w-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    <span>{copiedScript ? 'Tersalin' : 'Salin Script'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      downloadFile('pr-instagram-worker.mjs', generatedScript, 'text/javascript')
                    }
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>Unduh pr-instagram-worker.mjs</span>
                  </button>
                </div>
              </div>

              <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
                <div className="px-4 py-2.5 border-b border-slate-800 flex items-center justify-between text-xs text-slate-400">
                  <span className="font-mono">pr-instagram-worker.mjs</span>
                  <span>Node.js ESM · Playwright Chromium Stealth</span>
                </div>
                <pre className="p-4 overflow-x-auto text-xs font-mono text-slate-200 leading-relaxed max-h-[540px]">
                  {generatedScript}
                </pre>
              </div>
            </div>
          )}

          {activeTab === 'history' && (
            <div className="space-y-6">
              <div>
                <h1 className="font-display text-2xl font-semibold text-slate-900 tracking-tight">
                  Riwayat Tugas Instagram (My Tasks)
                </h1>
                <p className="mt-1 text-sm text-slate-600">
                  Data langsung dari <code className="font-mono text-slate-800">pr.social/my-tasks</code> khusus platform Instagram.
                </p>
              </div>

              {historyError && (
                <div className="p-4 bg-white border border-red-200 rounded-xl text-sm text-red-700 flex items-center gap-2.5">
                  <XCircle className="h-4 w-4 text-red-600 shrink-0" />
                  <span>{historyError}</span>
                </div>
              )}

              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                {loadingHistory ? (
                  <div className="p-6 space-y-3">
                    {[1, 2, 3].map((row) => (
                      <div key={row} className="h-10 bg-slate-100 rounded animate-pulse" />
                    ))}
                  </div>
                ) : historyRows.length === 0 ? (
                  <div className="p-10 text-center space-y-3">
                    <p className="text-sm text-slate-600">Belum ada riwayat tugas Instagram yang dimuat.</p>
                    <button
                      type="button"
                      onClick={handleFetchHistory}
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-medium hover:bg-slate-800 cursor-pointer"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>Muat Riwayat My Tasks</span>
                    </button>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-sm">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                          <th className="py-2.5 px-4">Order</th>
                          <th className="py-2.5 px-4">Aksi</th>
                          <th className="py-2.5 px-4">Target</th>
                          <th className="py-2.5 px-4">Status</th>
                          <th className="py-2.5 px-4">Waktu</th>
                          <th className="py-2.5 px-4 text-right">Reward</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {historyRows.map((row, idx) => {
                          const st = formatHistoryStatus(row.status);
                          return (
                            <tr key={`${row.id}-${idx}`} className="hover:bg-slate-50/80">
                              <td className="py-2.5 px-4 font-mono tabular-nums text-xs text-slate-600">
                                #{row.order_id}
                              </td>
                              <td className="py-2.5 px-4 font-medium text-slate-900 whitespace-nowrap">
                                {formatActionLabel(row.action)}
                              </td>
                              <td className="py-2.5 px-4 text-xs font-mono text-slate-700">
                                {row.target || row.target_url || '-'}
                              </td>
                              <td className="py-2.5 px-4 text-xs font-medium whitespace-nowrap">
                                <span
                                  className={
                                    st.tone === 'ok'
                                      ? 'text-emerald-700'
                                      : st.tone === 'warn'
                                      ? 'text-amber-700'
                                      : st.tone === 'bad'
                                      ? 'text-red-700'
                                      : 'text-slate-600'
                                  }
                                >
                                  {st.label}
                                </span>
                              </td>
                              <td className="py-2.5 px-4 font-mono tabular-nums text-xs text-slate-500">
                                {row.at}
                              </td>
                              <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-slate-900">
                                ${Number(row.reward || 0).toFixed(4)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
