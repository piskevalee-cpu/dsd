import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { filesBase, isContainerKey } from '../lib/fileSource';
import { api } from '../lib/api';
import type {
  FileAccount,
  FileAccountsResponse,
  FileAccountViewState,
  FileAccountWorkspace,
  FileManagerPersistedState,
  FileTabState,
} from '../types';

const STORAGE_KEY = 'dsd.fileManager.state.v2';
const LEGACY_STORAGE_KEY = 'dsd.fileManager.state.v1';
const IDLE_HOURS_KEY = 'dsd.fileManager.idleHours';
const DEFAULT_IDLE_TIMEOUT_HOURS = 3;

// Adaptive high-speed transfer parameters:
// - Single pipelined stream for < 32 MiB files
// - Parallel sliced pwrite with adaptive slice sizing for huge files (50+ GB -> 800 slices at 64 MiB)
// - Automatic per-slice retry with exponential backoff so transient blips never abort multi-hour transfers
const PARALLEL_THRESHOLD_BYTES = 32 * 1024 * 1024;
const SLICE_16M = 16 * 1024 * 1024;
const SLICE_32M = 32 * 1024 * 1024;
const SLICE_64M = 64 * 1024 * 1024;
const PARALLEL_STREAMS = 4;
const SMALL_FILE_CONCURRENCY = 4;
const MAX_SLICE_RETRIES = 5;
const PROGRESS_THROTTLE_MS = 100; // ~10 Hz UI updates (prevents 200 Hz full-app re-renders)

function sliceSizeForFile(size: number): number {
  if (size >= 10 * 1024 * 1024 * 1024) return SLICE_64M;
  if (size >= 1024 * 1024 * 1024) return SLICE_32M;
  return SLICE_16M;
}

export interface FileUploadItem {
  id: number;
  name: string;
  dir: string;
  account: string;
  size: number;
  loaded: number;
  speedBps: number;
  status: 'uploading' | 'done' | 'error' | 'cancelled';
  error?: string;
}

export const CLIPBOARD_TTL_MS = 5 * 60 * 1000;

export interface FileClipboard {
  sourceAccount: string;
  paths: string[];
  copiedAt: number;
  /** 'cut' pastes as a move (and clears after a successful paste) */
  mode?: 'copy' | 'cut';
}

interface UploadController {
  aborted: boolean;
  sessionId?: string;
  xhrs: Set<XMLHttpRequest>;
}

function loadCachedIdleHours(): number {
  try {
    const n = Number(window.localStorage.getItem(IDLE_HOURS_KEY));
    if (Number.isFinite(n) && n >= 1 && n <= 168) return Math.round(n);
  } catch {
    // ignore
  }
  return DEFAULT_IDLE_TIMEOUT_HOURS;
}

interface FileManagerContextValue {
  accounts: FileAccount[];
  defaultAccount: string;
  hydrated: boolean;
  openAccounts: string[];
  activeAccount: string;
  idleTimeoutHours: number;
  workspaces: Record<string, FileAccountWorkspace>;
  activeWorkspace: FileAccountWorkspace | null;
  /** Backwards-compatible map of each account's currently active tab. */
  tabs: Record<string, FileAccountViewState>;
  activeTab: FileTabState | null;
  // Account tabs
  openAccount: (username: string, initialPath?: string) => void;
  closeAccount: (username: string) => void;
  setActiveAccount: (username: string) => void;
  reorderAccounts: (fromIndex: number, toIndex: number) => void;
  // Per-account folder tabs
  openFolderTab: (account: string, initialPath?: string, activate?: boolean) => string;
  closeFolderTab: (account: string, tabId: string) => void;
  duplicateFolderTab: (account: string, tabId: string) => void;
  closeOtherFolderTabs: (account: string, tabId: string) => void;
  setActiveFolderTab: (account: string, tabId: string) => void;
  reorderFolderTabs: (account: string, fromIndex: number, toIndex: number) => void;
  // Navigation & view state (applies to tabId or active tab of account)
  navigate: (account: string, path: string, tabId?: string) => void;
  goBack: (account: string, tabId?: string) => void;
  goForward: (account: string, tabId?: string) => void;
  goUp: (account: string, tabId?: string) => void;
  updateView: (account: string, partial: Partial<FileAccountViewState>, tabId?: string) => void;
  touchActivity: () => void;
  setIdleTimeoutHours: (hours: number) => void;
  resetAllToHome: () => void;
  refreshAccounts: () => Promise<void>;
  // Persistent global upload queue (survives tab, account, and route switches)
  uploads: FileUploadItem[];
  lastUploadCompletedAt: number;
  queueUploads: (files: File[], dir: string, targetAccount?: string) => void;
  cancelUpload: (id: number) => void;
  dismissUpload: (id: number) => void;
  clearFinishedUploads: () => void;
  // Ephemeral copy-paste clipboard (5-minute TTL, auto-expiring, not editable)
  clipboard: FileClipboard | null;
  copyToClipboard: (sourceAccount: string, paths: string[], mode?: 'copy' | 'cut') => void;
  clearClipboard: () => void;
  getActiveClipboard: () => FileClipboard | null;
}

const FileManagerContext = createContext<FileManagerContextValue | null>(null);

function makeTabId(): string {
  try {
    return crypto.randomUUID().slice(0, 8);
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }
}

function normalizePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '/';
  const withRoot = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const cleaned = withRoot.replace(/\/{2,}/g, '/');
  return cleaned.length > 1 && cleaned.endsWith('/') ? cleaned.slice(0, -1) : cleaned;
}

function parentOf(path: string): string {
  const clean = normalizePath(path);
  if (clean === '/') return '/';
  const idx = clean.lastIndexOf('/');
  return idx <= 0 ? '/' : clean.slice(0, idx);
}

function makeTab(
  account: string,
  currentPath: string,
  seed?: Partial<FileAccountViewState>,
  id?: string,
): FileTabState {
  const start = normalizePath(currentPath || '/');
  return {
    id: id || makeTabId(),
    account,
    currentPath: start,
    history: [start],
    historyIndex: 0,
    viewMode: seed?.viewMode === 'grid' ? 'grid' : 'list',
    sortKey:
      seed?.sortKey === 'modified' ||
      seed?.sortKey === 'size' ||
      seed?.sortKey === 'type'
        ? seed.sortKey
        : 'name',
    sortDir: seed?.sortDir === 'desc' ? 'desc' : 'asc',
    showHidden: seed?.showHidden === true,
  };
}

function makeWorkspace(account: string, initialPath: string): FileAccountWorkspace {
  const tab = makeTab(account, initialPath);
  return { account, tabs: [tab], activeTabId: tab.id };
}

function sanitizeTab(account: string, raw: unknown): FileTabState | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Partial<FileTabState>;
  const history = Array.isArray(t.history)
    ? t.history.filter((p): p is string => typeof p === 'string' && p.length > 0).map(normalizePath)
    : [];
  const index =
    typeof t.historyIndex === 'number' && Number.isFinite(t.historyIndex)
      ? Math.min(Math.max(0, Math.floor(t.historyIndex)), Math.max(0, history.length - 1))
      : Math.max(0, history.length - 1);
  const currentPath = normalizePath(
    typeof t.currentPath === 'string' ? t.currentPath : history[index] ?? '/',
  );
  return {
    id: typeof t.id === 'string' && t.id.trim() ? t.id.trim() : makeTabId(),
    account,
    currentPath,
    history: history.length > 0 ? history : [currentPath],
    historyIndex: history.length > 0 ? index : 0,
    viewMode: t.viewMode === 'grid' ? 'grid' : 'list',
    sortKey:
      t.sortKey === 'modified' ||
      t.sortKey === 'size' ||
      t.sortKey === 'type'
        ? t.sortKey
        : 'name',
    sortDir: t.sortDir === 'desc' ? 'desc' : 'asc',
    showHidden: t.showHidden === true,
  };
}

function sanitizeState(raw: unknown): FileManagerPersistedState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<FileManagerPersistedState>;
  if (!Array.isArray(obj.openAccounts) || typeof obj.activeAccount !== 'string') return null;
  const openAccounts = Array.from(
    new Set(obj.openAccounts.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)),
  );
  if (openAccounts.length === 0) return null;

  const workspaces: Record<string, FileAccountWorkspace> = {};
  for (const username of openAccounts) {
    const rawWs =
      obj.workspaces && typeof obj.workspaces === 'object' ? obj.workspaces[username] : undefined;
    if (rawWs && Array.isArray(rawWs.tabs) && rawWs.tabs.length > 0) {
      const cleanedTabs = rawWs.tabs
        .map((t) => sanitizeTab(username, t))
        .filter((t): t is FileTabState => t !== null);
      if (cleanedTabs.length > 0) {
        const activeTabId = cleanedTabs.some((t) => t.id === rawWs.activeTabId)
          ? rawWs.activeTabId
          : cleanedTabs[0].id;
        workspaces[username] = { account: username, tabs: cleanedTabs, activeTabId };
        continue;
      }
    }
    // Legacy v1 migration (`tabs: Record<string, FileAccountViewState>`)
    const legacyTab = obj.tabs && typeof obj.tabs === 'object' ? obj.tabs[username] : undefined;
    const cleanedLegacy = sanitizeTab(username, legacyTab);
    if (cleanedLegacy) {
      workspaces[username] = {
        account: username,
        tabs: [cleanedLegacy],
        activeTabId: cleanedLegacy.id,
      };
    } else {
      workspaces[username] = makeWorkspace(username, '/');
    }
  }

  const activeAccount = openAccounts.includes(obj.activeAccount)
    ? obj.activeAccount
    : openAccounts[0];
  const lastActivity =
    typeof obj.lastActivity === 'number' && Number.isFinite(obj.lastActivity)
      ? obj.lastActivity
      : undefined;
  return { activeAccount, openAccounts, workspaces, lastActivity };
}

function loadLocalState(): FileManagerPersistedState | null {
  try {
    const v2 = window.localStorage.getItem(STORAGE_KEY);
    if (v2) {
      const parsed = sanitizeState(JSON.parse(v2) as unknown);
      if (parsed) return parsed;
    }
    const v1 = window.localStorage.getItem(LEGACY_STORAGE_KEY);
    if (v1) return sanitizeState(JSON.parse(v1) as unknown);
    return null;
  } catch {
    return null;
  }
}

function reorder<T>(arr: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= arr.length || to >= arr.length) return arr;
  const next = [...arr];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

function mutateWorkspaceTab(
  workspaces: Record<string, FileAccountWorkspace>,
  account: string,
  tabId: string | undefined,
  updater: (tab: FileTabState) => FileTabState,
): Record<string, FileAccountWorkspace> {
  const ws = workspaces[account];
  if (!ws || ws.tabs.length === 0) return workspaces;
  const targetId = tabId && ws.tabs.some((t) => t.id === tabId) ? tabId : ws.activeTabId;
  const idx = ws.tabs.findIndex((t) => t.id === targetId);
  if (idx < 0) return workspaces;
  const prevTab = ws.tabs[idx];
  const nextTab = updater(prevTab);
  if (nextTab === prevTab) return workspaces;
  const nextTabs = [...ws.tabs];
  nextTabs[idx] = nextTab;
  return {
    ...workspaces,
    [account]: { ...ws, tabs: nextTabs },
  };
}

export function FileManagerProvider({ children }: { children: ReactNode }) {
  const initialRef = useRef<FileManagerPersistedState | null | undefined>(undefined);
  if (initialRef.current === undefined) {
    initialRef.current = loadLocalState();
  }

  const [accounts, setAccounts] = useState<FileAccount[]>([]);
  const [defaultAccount, setDefaultAccount] = useState<string>('');
  const [hydrated, setHydrated] = useState(false);
  const [idleTimeoutHours, setIdleTimeoutHoursState] = useState<number>(loadCachedIdleHours);
  const [uploads, setUploads] = useState<FileUploadItem[]>([]);
  const [lastUploadCompletedAt, setLastUploadCompletedAt] = useState(0);
  const [clipboard, setClipboard] = useState<FileClipboard | null>(null);
  const clipboardRef = useRef<FileClipboard | null>(null);
  clipboardRef.current = clipboard;
  const clipboardTimerRef = useRef<number | null>(null);
  const uploadIdRef = useRef(1);
  const uploadControllersRef = useRef<Map<number, UploadController>>(new Map());
  const uploadQueueRef = useRef<Array<{ id: number; file: File; dir: string; account: string }>>([]);
  const activeSmallCountRef = useRef(0);
  const [openAccounts, setOpenAccounts] = useState<string[]>(
    initialRef.current?.openAccounts ?? [],
  );
  const [activeAccount, setActiveAccountState] = useState<string>(
    initialRef.current?.activeAccount ?? '',
  );
  const [workspaces, setWorkspaces] = useState<Record<string, FileAccountWorkspace>>(
    initialRef.current?.workspaces ?? {},
  );

  const accountsRef = useRef<FileAccount[]>([]);
  accountsRef.current = accounts;
  const idleHoursRef = useRef<number>(idleTimeoutHours);
  idleHoursRef.current = idleTimeoutHours;
  const lastActivityRef = useRef<number>(initialRef.current?.lastActivity ?? Date.now());
  const hydratedRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const stateRef = useRef<{
    activeAccount: string;
    openAccounts: string[];
    workspaces: Record<string, FileAccountWorkspace>;
  }>({
    activeAccount: initialRef.current?.activeAccount ?? '',
    openAccounts: initialRef.current?.openAccounts ?? [],
    workspaces: initialRef.current?.workspaces ?? {},
  });
  stateRef.current = { activeAccount, openAccounts, workspaces };

  const setIdleTimeoutHours = useCallback((hours: number) => {
    const clamped = Math.min(168, Math.max(1, Math.round(hours || DEFAULT_IDLE_TIMEOUT_HOURS)));
    idleHoursRef.current = clamped;
    setIdleTimeoutHoursState(clamped);
    try {
      window.localStorage.setItem(IDLE_HOURS_KEY, String(clamped));
    } catch {
      // ignore
    }
  }, []);

  const homeFor = useCallback((username: string): string => {
    return accountsRef.current.find((a) => a.username === username)?.home || '/';
  }, []);

  const persistState = useCallback(
    (next: {
      activeAccount: string;
      openAccounts: string[];
      workspaces: Record<string, FileAccountWorkspace>;
    }) => {
      if (!next.openAccounts.length) return;
      const payload: FileManagerPersistedState = {
        activeAccount: next.activeAccount,
        openAccounts: next.openAccounts,
        lastActivity: lastActivityRef.current,
        workspaces: next.workspaces,
      };
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
      } catch {
        // ignore storage quota errors
      }
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        void api('/api/files/state', { method: 'PUT', body: { state: payload } }).catch(() => {
          // keep local copy if backend temporarily unreachable
        });
      }, 400);
    },
    [],
  );

  const touchActivity = useCallback(() => {
    lastActivityRef.current = Date.now();
    if (hydratedRef.current) {
      persistState(stateRef.current);
    }
  }, [persistState]);

  const updateUpload = useCallback((id: number, patch: Partial<FileUploadItem>) => {
    setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, ...patch } : u)));
  }, []);

  const uploadSingleStream = useCallback(
    (
      job: { id: number; file: File; dir: string; account: string },
      ctrl: UploadController,
      overwrite: boolean,
    ): Promise<{ ok: boolean; status: number; text: string }> =>
      new Promise((resolve) => {
        if (ctrl.aborted) {
          resolve({ ok: false, status: -1, text: 'Cancelled' });
          return;
        }
        const started = performance.now();
        let lastUiAt = 0;
        const params = new URLSearchParams({
          account: job.account,
          dir: job.dir,
          name: job.file.name,
          overwrite: overwrite ? '1' : '0',
        });
        const xhr = new XMLHttpRequest();
        ctrl.xhrs.add(xhr);
        xhr.open('POST', `${filesBase(job.account)}/upload?${params.toString()}`);
        xhr.withCredentials = true;
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('X-DSD-File-Size', String(job.file.size));
        xhr.upload.onprogress = (ev) => {
          if (!ev.lengthComputable) return;
          const now = performance.now();
          if (now - lastUiAt < PROGRESS_THROTTLE_MS && ev.loaded < ev.total) return;
          lastUiAt = now;
          const elapsed = Math.max(0.001, (now - started) / 1000);
          updateUpload(job.id, { loaded: ev.loaded, speedBps: ev.loaded / elapsed });
        };
        const finish = (ok: boolean, status: number, text: string) => {
          ctrl.xhrs.delete(xhr);
          resolve({ ok, status, text });
        };
        xhr.onload = () => finish(xhr.status >= 200 && xhr.status < 300, xhr.status, xhr.responseText ?? '');
        xhr.onerror = () => finish(false, 0, 'Network error');
        xhr.onabort = () => finish(false, -1, 'Cancelled');
        xhr.send(job.file);
      }),
    [updateUpload],
  );

  const uploadParallelSliced = useCallback(
    async (
      job: { id: number; file: File; dir: string; account: string },
      ctrl: UploadController,
    ): Promise<{ ok: boolean; error?: string; fallback?: boolean }> => {
      let initRes: { id: string; name: string; size: number };
      try {
        initRes = await api<{ id: string; name: string; size: number }>('/api/files/upload/init', {
          method: 'POST',
          body: {
            account: job.account,
            dir: job.dir,
            name: job.file.name,
            size: job.file.size,
            overwrite: false,
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Upload init failed';
        const status = (err as { status?: number })?.status;
        // Only fall back to single-stream on older backends lacking sliced upload endpoints.
        if (status === 404 || status === 405 || status === 501) {
          return { ok: false, fallback: true };
        }
        return { ok: false, error: msg };
      }
      ctrl.sessionId = initRes.id;
      const started = performance.now();
      const totalSize = job.file.size;
      const sliceBytes = sliceSizeForFile(totalSize);
      const slices: Array<{ offset: number; end: number }> = [];
      for (let off = 0; off < totalSize; off += sliceBytes) {
        slices.push({ offset: off, end: Math.min(totalSize, off + sliceBytes) });
      }
      const perSliceLoaded = new Array<number>(slices.length).fill(0);
      let totalLoaded = 0;
      let lastUiAt = 0;
      let nextIdx = 0;
      let failedError: string | null = null;

      const setSliceLoaded = (idx: number, nextVal: number, force = false) => {
        const clamped = Math.max(0, Math.min(nextVal, slices[idx].end - slices[idx].offset));
        totalLoaded += clamped - perSliceLoaded[idx];
        perSliceLoaded[idx] = clamped;
        const now = performance.now();
        if (!force && now - lastUiAt < PROGRESS_THROTTLE_MS) return;
        lastUiAt = now;
        const elapsed = Math.max(0.001, (now - started) / 1000);
        updateUpload(job.id, { loaded: totalLoaded, speedBps: totalLoaded / elapsed });
      };

      const sleep = (ms: number) =>
        new Promise<void>((res) => {
          window.setTimeout(res, ms);
        });

      const sendSliceOnce = (idx: number): Promise<{ ok: boolean; retryable: boolean; error?: string }> =>
        new Promise((resolve) => {
          if (ctrl.aborted || failedError) {
            resolve({ ok: false, retryable: false });
            return;
          }
          const s = slices[idx];
          const blob = job.file.slice(s.offset, s.end);
          const params = new URLSearchParams({ id: initRes.id, offset: String(s.offset) });
          const xhr = new XMLHttpRequest();
          ctrl.xhrs.add(xhr);
          xhr.open('PUT', `/api/files/upload/part?${params.toString()}`);
          xhr.withCredentials = true;
          xhr.setRequestHeader('Content-Type', 'application/octet-stream');
          xhr.upload.onprogress = (ev) => {
            if (ev.lengthComputable) {
              setSliceLoaded(idx, ev.loaded);
            }
          };
          const finish = (ok: boolean, retryable: boolean, error?: string) => {
            ctrl.xhrs.delete(xhr);
            resolve({ ok, retryable, error });
          };
          xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              setSliceLoaded(idx, s.end - s.offset, true);
              finish(true, false);
            } else {
              const retryable = xhr.status === 408 || xhr.status === 429 || xhr.status >= 500;
              finish(false, retryable, xhr.responseText || `Upload part failed (${xhr.status})`);
            }
          };
          xhr.onerror = () => finish(false, true, 'Network error during part upload');
          xhr.onabort = () => finish(false, false);
          xhr.send(blob);
        });

      const sendSliceWithRetry = async (idx: number): Promise<void> => {
        for (let attempt = 0; attempt <= MAX_SLICE_RETRIES; attempt++) {
          if (ctrl.aborted || failedError) return;
          const res = await sendSliceOnce(idx);
          if (res.ok) return;
          if (!res.retryable || attempt === MAX_SLICE_RETRIES || ctrl.aborted) {
            if (!ctrl.aborted && res.error) {
              failedError = failedError ?? res.error;
            }
            return;
          }
          // Roll back partial progress for this slice and retry idempotently at the exact offset.
          setSliceLoaded(idx, 0, true);
          await sleep(Math.min(8000, 500 * 2 ** attempt));
        }
      };

      const worker = async () => {
        while (!ctrl.aborted && !failedError) {
          const i = nextIdx++;
          if (i >= slices.length) break;
          await sendSliceWithRetry(i);
        }
      };

      const workers: Promise<void>[] = [];
      const count = Math.min(PARALLEL_STREAMS, slices.length);
      for (let w = 0; w < count; w++) workers.push(worker());
      await Promise.all(workers);

      if (ctrl.aborted || failedError) {
        void api(`/api/files/upload/${encodeURIComponent(initRes.id)}`, { method: 'DELETE' }).catch(() => {});
        return { ok: false, error: ctrl.aborted ? 'Cancelled' : failedError ?? 'Upload failed' };
      }

      try {
        await api('/api/files/upload/complete', { method: 'POST', body: { id: initRes.id } });
        return { ok: true };
      } catch (err) {
        void api(`/api/files/upload/${encodeURIComponent(initRes.id)}`, { method: 'DELETE' }).catch(() => {});
        return { ok: false, error: err instanceof Error ? err.message : 'Commit failed' };
      }
    },
    [updateUpload],
  );

  const pumpUploads = useCallback(() => {
    while (activeSmallCountRef.current < SMALL_FILE_CONCURRENCY && uploadQueueRef.current.length > 0) {
      const job = uploadQueueRef.current.shift()!;
      activeSmallCountRef.current += 1;
      const ctrl: UploadController = { aborted: false, xhrs: new Set() };
      uploadControllersRef.current.set(job.id, ctrl);

      void (async () => {
        try {
          if (!isContainerKey(job.account) && job.file.size >= PARALLEL_THRESHOLD_BYTES) {
            const pRes = await uploadParallelSliced(job, ctrl);
            if (pRes.ok) {
              touchActivity();
              updateUpload(job.id, { loaded: job.file.size, status: 'done' });
              setLastUploadCompletedAt(Date.now());
              return;
            }
            if (!pRes.fallback) {
              if (ctrl.aborted) {
                updateUpload(job.id, { status: 'cancelled', speedBps: 0 });
              } else {
                updateUpload(job.id, { status: 'error', speedBps: 0, error: pRes.error || 'Upload failed' });
              }
              return;
            }
          }

          const sRes = await uploadSingleStream(job, ctrl, false);
          if (sRes.ok) {
            touchActivity();
            updateUpload(job.id, { loaded: job.file.size, status: 'done' });
            setLastUploadCompletedAt(Date.now());
          } else if (ctrl.aborted || sRes.status === -1) {
            updateUpload(job.id, { status: 'cancelled', speedBps: 0 });
          } else {
            let errText = sRes.text;
            try {
              const parsed = JSON.parse(sRes.text) as { error?: string };
              if (parsed.error) errText = parsed.error;
            } catch {
              // raw text
            }
            updateUpload(job.id, { status: 'error', speedBps: 0, error: errText || 'Upload failed' });
          }
        } finally {
          uploadControllersRef.current.delete(job.id);
          activeSmallCountRef.current = Math.max(0, activeSmallCountRef.current - 1);
          pumpUploads();
        }
      })();
    }
  }, [touchActivity, updateUpload, uploadParallelSliced, uploadSingleStream]);

  const queueUploads = useCallback(
    (files: File[], dir: string, targetAccount?: string) => {
      if (files.length === 0) return;
      const acct = targetAccount || stateRef.current.activeAccount;
      const newItems: FileUploadItem[] = [];
      for (const file of files) {
        const id = uploadIdRef.current++;
        newItems.push({
          id,
          name: file.name,
          dir,
          account: acct,
          size: file.size,
          loaded: 0,
          speedBps: 0,
          status: 'uploading',
        });
        uploadQueueRef.current.push({ id, file, dir, account: acct });
      }
      setUploads((prev) => [...prev.slice(-16), ...newItems]);
      pumpUploads();
    },
    [pumpUploads],
  );

  const cancelUpload = useCallback(
    (id: number) => {
      const qIdx = uploadQueueRef.current.findIndex((j) => j.id === id);
      if (qIdx >= 0) {
        uploadQueueRef.current.splice(qIdx, 1);
        updateUpload(id, { status: 'cancelled', speedBps: 0 });
        return;
      }
      const ctrl = uploadControllersRef.current.get(id);
      if (ctrl) {
        ctrl.aborted = true;
        for (const xhr of ctrl.xhrs) {
          try {
            xhr.abort();
          } catch {
            // ignore
          }
        }
        if (ctrl.sessionId) {
          void api(`/api/files/upload/${encodeURIComponent(ctrl.sessionId)}`, { method: 'DELETE' }).catch(() => {});
        }
        updateUpload(id, { status: 'cancelled', speedBps: 0 });
      }
    },
    [updateUpload],
  );

  const dismissUpload = useCallback((id: number) => {
    setUploads((prev) => prev.filter((u) => u.id !== id));
  }, []);

  const clearFinishedUploads = useCallback(() => {
    setUploads((prev) => prev.filter((u) => u.status === 'uploading'));
  }, []);

  const copyToClipboard = useCallback((sourceAccount: string, paths: string[], mode: 'copy' | 'cut' = 'copy') => {
    const clean = Array.from(new Set(paths.filter(Boolean)));
    if (clean.length === 0) return;
    if (clipboardTimerRef.current !== null) {
      window.clearTimeout(clipboardTimerRef.current);
      clipboardTimerRef.current = null;
    }
    const next: FileClipboard = {
      sourceAccount,
      paths: clean,
      copiedAt: Date.now(),
      mode,
    };
    clipboardRef.current = next;
    setClipboard(next);
    clipboardTimerRef.current = window.setTimeout(() => {
      clipboardTimerRef.current = null;
      clipboardRef.current = null;
      setClipboard(null);
    }, CLIPBOARD_TTL_MS);
  }, []);

  const clearClipboard = useCallback(() => {
    if (clipboardTimerRef.current !== null) {
      window.clearTimeout(clipboardTimerRef.current);
      clipboardTimerRef.current = null;
    }
    clipboardRef.current = null;
    setClipboard(null);
  }, []);

  const getActiveClipboard = useCallback((): FileClipboard | null => {
    const cur = clipboardRef.current;
    if (!cur) return null;
    if (Date.now() - cur.copiedAt >= CLIPBOARD_TTL_MS) {
      if (clipboardTimerRef.current !== null) {
        window.clearTimeout(clipboardTimerRef.current);
        clipboardTimerRef.current = null;
      }
      clipboardRef.current = null;
      setClipboard(null);
      return null;
    }
    return cur;
  }, []);

  useEffect(() => {
    return () => {
      if (clipboardTimerRef.current !== null) {
        window.clearTimeout(clipboardTimerRef.current);
      }
    };
  }, []);

  const resetAllToHome = useCallback(() => {
    const list = accountsRef.current;
    const accts = stateRef.current.openAccounts;
    if (accts.length === 0) return;
    const nextWs: Record<string, FileAccountWorkspace> = {};
    for (const u of accts) {
      nextWs[u] = makeWorkspace(u, list.find((a) => a.username === u)?.home || '/');
    }
    lastActivityRef.current = Date.now();
    setWorkspaces(nextWs);
  }, []);

  useEffect(() => {
    if (!hydratedRef.current) return;
    persistState({ activeAccount, openAccounts, workspaces });
  }, [activeAccount, openAccounts, workspaces, persistState]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    };
  }, []);

  const refreshAccounts = useCallback(async () => {
    try {
      const res = await api<FileAccountsResponse>('/api/files/accounts');
      const list = res.accounts ?? [];
      accountsRef.current = list;
      setAccounts(list);
      if (res.default_account) setDefaultAccount(res.default_account);
      if (list.length > 0) {
        const allUsernames = list.map((a) => a.username);
        setWorkspaces((cur) => {
          let changed = false;
          const next = { ...cur };
          for (const a of list) {
            if (!next[a.username] || next[a.username].tabs.length === 0) {
              next[a.username] = makeWorkspace(a.username, a.home || '/');
              changed = true;
            }
          }
          return changed ? next : cur;
        });
        setOpenAccounts((prev) => {
          const merged = Array.from(new Set([...prev, ...allUsernames]));
          return merged.length === prev.length ? prev : merged;
        });
        setActiveAccountState((cur) =>
          cur && (isContainerKey(cur) || allUsernames.includes(cur)) ? cur : res.default_account || allUsernames[0],
        );
      }
    } catch {
      // ignore transient failures
    }
  }, []);

  // Periodically check inactivity reset (default 3h) and on tab refocus.
  useEffect(() => {
    const checkIdle = () => {
      if (!hydratedRef.current) return;
      const limitMs = idleHoursRef.current * 3600 * 1000;
      if (Date.now() - lastActivityRef.current >= limitMs) {
        resetAllToHome();
      }
    };
    const interval = window.setInterval(checkIdle, 60_000);
    const onVis = () => {
      if (document.visibilityState === 'visible') checkIdle();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [resetAllToHome]);

  // Hydrate accounts + settings timeout + server-persisted state (falling back to localStorage).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let accountsRes: FileAccountsResponse | null = null;
      let serverState: FileManagerPersistedState | null = null;
      let timeoutHours = idleHoursRef.current;
      try {
        accountsRes = await api<FileAccountsResponse>('/api/files/accounts');
      } catch {
        accountsRes = null;
      }
      try {
        const s = await api<{ file_manager_idle_timeout_hours?: number }>('/api/settings');
        if (typeof s.file_manager_idle_timeout_hours === 'number' && s.file_manager_idle_timeout_hours >= 1) {
          timeoutHours = Math.min(168, Math.max(1, Math.round(s.file_manager_idle_timeout_hours)));
          setIdleTimeoutHours(timeoutHours);
        }
      } catch {
        // keep cached/default timeout
      }
      try {
        const res = await api<{ state: unknown }>('/api/files/state');
        serverState = sanitizeState(res.state);
      } catch {
        serverState = null;
      }
      if (cancelled) return;

      const list = accountsRes?.accounts ?? [];
      if (accountsRes) {
        accountsRef.current = list;
        setAccounts(list);
        if (accountsRes.default_account) setDefaultAccount(accountsRes.default_account);
      }

      const chosen = serverState ?? loadLocalState();
      const allHostAccounts = list.map((a) => a.username);
      const defaultAcct = accountsRes?.default_account || allHostAccounts[0] || '';
      const expired =
        chosen?.lastActivity !== undefined &&
        Date.now() - chosen.lastActivity >= timeoutHours * 3600 * 1000;

      if (chosen && chosen.workspaces && !expired) {
        lastActivityRef.current = chosen.lastActivity ?? Date.now();
        const nextWs: Record<string, FileAccountWorkspace> = { ...chosen.workspaces };
        const mergedAccounts = Array.from(
          new Set([
            ...chosen.openAccounts,
            ...stateRef.current.openAccounts,
            ...allHostAccounts,
          ]),
        );
        if (defaultAcct && !chosen.openAccounts.includes(defaultAcct) && mergedAccounts.includes(defaultAcct)) {
          const withoutDefault = mergedAccounts.filter((u) => u !== defaultAcct);
          mergedAccounts.splice(0, mergedAccounts.length, defaultAcct, ...withoutDefault);
        }
        for (const u of mergedAccounts) {
          if (stateRef.current.workspaces[u] && !chosen.workspaces[u]) {
            nextWs[u] = stateRef.current.workspaces[u];
          }
          if (!nextWs[u] || nextWs[u].tabs.length === 0) {
            nextWs[u] = makeWorkspace(u, list.find((a) => a.username === u)?.home || '/');
          }
        }
        const deepLinkExtras = stateRef.current.openAccounts.filter(
          (u) => !chosen.openAccounts.includes(u),
        );
        setWorkspaces(nextWs);
        setOpenAccounts(mergedAccounts);
        setActiveAccountState(
          deepLinkExtras.length > 0 && mergedAccounts.includes(stateRef.current.activeAccount)
            ? stateRef.current.activeAccount
            : mergedAccounts.includes(chosen.activeAccount)
              ? chosen.activeAccount
              : defaultAcct || mergedAccounts[0],
        );
      } else if (accountsRes && list.length > 0) {
        // Fresh load or inactivity reset: reset every account to its home directory
        lastActivityRef.current = Date.now();
        const nextWs: Record<string, FileAccountWorkspace> = {};
        for (const a of list) {
          nextWs[a.username] = makeWorkspace(a.username, a.home || '/');
        }
        setWorkspaces(nextWs);
        setOpenAccounts(allHostAccounts);
        setActiveAccountState(defaultAcct);
      }

      hydratedRef.current = true;
      setHydrated(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [setIdleTimeoutHours]);

  const openAccount = useCallback(
    (username: string, initialPath?: string) => {
      const clean = username.trim();
      if (!clean) return;
      const start = initialPath ? normalizePath(initialPath) : homeFor(clean);
      setWorkspaces((prev) => {
        const existing = prev[clean];
        if (!existing || existing.tabs.length === 0) {
          return { ...prev, [clean]: makeWorkspace(clean, start) };
        }
        if (!initialPath) return prev;
        // If a tab already shows this path, activate it; otherwise open it in the active tab
        const match = existing.tabs.find((t) => t.currentPath === start);
        if (match) {
          return { ...prev, [clean]: { ...existing, activeTabId: match.id } };
        }
        return mutateWorkspaceTab(prev, clean, existing.activeTabId, (tab) => {
          const history = [...tab.history.slice(0, tab.historyIndex + 1), start];
          return { ...tab, currentPath: start, history, historyIndex: history.length - 1 };
        });
      });
      setOpenAccounts((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
      setActiveAccountState(clean);
    },
    [homeFor],
  );

  const closeAccount = useCallback((key: string) => {
    if (!isContainerKey(key)) return;
    const remaining = stateRef.current.openAccounts.filter((item) => item !== key);
    setOpenAccounts(remaining);
    setActiveAccountState((cur) => cur === key ? remaining.at(-1) || defaultAccount : cur);
    setWorkspaces((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, [defaultAccount]);

  const setActiveAccount = useCallback(
    (username: string) => {
      if (!username) return;
      if (!stateRef.current.openAccounts.includes(username)) {
        openAccount(username);
        return;
      }
      setActiveAccountState(username);
    },
    [openAccount],
  );

  const reorderAccounts = useCallback((fromIndex: number, toIndex: number) => {
    setOpenAccounts((prev) => reorder(prev, fromIndex, toIndex));
  }, []);

  const openFolderTab = useCallback(
    (account: string, initialPath?: string, activate = true): string => {
      const ws = stateRef.current.workspaces[account];
      const active = ws?.tabs.find((t) => t.id === ws.activeTabId) ?? ws?.tabs[0];
      const path = initialPath ? normalizePath(initialPath) : active?.currentPath || homeFor(account);
      const tab = makeTab(account, path, active);
      setWorkspaces((prev) => {
        const curWs = prev[account] ?? makeWorkspace(account, path);
        const existingTabs = prev[account] ? curWs.tabs : [];
        return {
          ...prev,
          [account]: {
            account,
            tabs: [...existingTabs, tab],
            activeTabId: activate ? tab.id : curWs.activeTabId,
          },
        };
      });
      return tab.id;
    },
    [homeFor],
  );

  const closeFolderTab = useCallback((account: string, tabId: string) => {
    setWorkspaces((prev) => {
      const ws = prev[account];
      if (!ws || ws.tabs.length <= 1) return prev;
      const idx = ws.tabs.findIndex((t) => t.id === tabId);
      if (idx < 0) return prev;
      const nextTabs = ws.tabs.filter((t) => t.id !== tabId);
      const activeTabId =
        ws.activeTabId === tabId
          ? nextTabs[Math.min(idx, nextTabs.length - 1)]?.id ?? nextTabs[0].id
          : ws.activeTabId;
      return { ...prev, [account]: { ...ws, tabs: nextTabs, activeTabId } };
    });
  }, []);

  const duplicateFolderTab = useCallback((account: string, tabId: string) => {
    setWorkspaces((prev) => {
      const ws = prev[account];
      if (!ws) return prev;
      const idx = ws.tabs.findIndex((t) => t.id === tabId);
      if (idx < 0) return prev;
      const src = ws.tabs[idx];
      const clone = makeTab(account, src.currentPath, src);
      const nextTabs = [...ws.tabs];
      nextTabs.splice(idx + 1, 0, clone);
      return { ...prev, [account]: { ...ws, tabs: nextTabs, activeTabId: clone.id } };
    });
  }, []);

  const closeOtherFolderTabs = useCallback((account: string, tabId: string) => {
    setWorkspaces((prev) => {
      const ws = prev[account];
      if (!ws) return prev;
      const keep = ws.tabs.find((t) => t.id === tabId);
      if (!keep) return prev;
      return { ...prev, [account]: { ...ws, tabs: [keep], activeTabId: keep.id } };
    });
  }, []);

  const setActiveFolderTab = useCallback((account: string, tabId: string) => {
    setWorkspaces((prev) => {
      const ws = prev[account];
      if (!ws || ws.activeTabId === tabId || !ws.tabs.some((t) => t.id === tabId)) return prev;
      return { ...prev, [account]: { ...ws, activeTabId: tabId } };
    });
  }, []);

  const reorderFolderTabs = useCallback((account: string, fromIndex: number, toIndex: number) => {
    setWorkspaces((prev) => {
      const ws = prev[account];
      if (!ws) return prev;
      const nextTabs = reorder(ws.tabs, fromIndex, toIndex);
      if (nextTabs === ws.tabs) return prev;
      return { ...prev, [account]: { ...ws, tabs: nextTabs } };
    });
  }, []);

  const navigate = useCallback((account: string, path: string, tabId?: string) => {
    lastActivityRef.current = Date.now();
    const target = normalizePath(path);
    setWorkspaces((prev) =>
      mutateWorkspaceTab(prev, account, tabId, (tab) => {
        if (tab.currentPath === target) return tab;
        const history = [...tab.history.slice(0, tab.historyIndex + 1), target];
        return { ...tab, currentPath: target, history, historyIndex: history.length - 1 };
      }),
    );
  }, []);

  const goBack = useCallback((account: string, tabId?: string) => {
    setWorkspaces((prev) =>
      mutateWorkspaceTab(prev, account, tabId, (tab) => {
        if (tab.historyIndex <= 0) return tab;
        const idx = tab.historyIndex - 1;
        return { ...tab, historyIndex: idx, currentPath: tab.history[idx] };
      }),
    );
  }, []);

  const goForward = useCallback((account: string, tabId?: string) => {
    setWorkspaces((prev) =>
      mutateWorkspaceTab(prev, account, tabId, (tab) => {
        if (tab.historyIndex >= tab.history.length - 1) return tab;
        const idx = tab.historyIndex + 1;
        return { ...tab, historyIndex: idx, currentPath: tab.history[idx] };
      }),
    );
  }, []);

  const goUp = useCallback((account: string, tabId?: string) => {
    setWorkspaces((prev) =>
      mutateWorkspaceTab(prev, account, tabId, (tab) => {
        const up = parentOf(tab.currentPath);
        if (up === tab.currentPath) return tab;
        const history = [...tab.history.slice(0, tab.historyIndex + 1), up];
        return { ...tab, currentPath: up, history, historyIndex: history.length - 1 };
      }),
    );
  }, []);

  const updateView = useCallback(
    (account: string, partial: Partial<FileAccountViewState>, tabId?: string) => {
      setWorkspaces((prev) =>
        mutateWorkspaceTab(prev, account, tabId, (tab) => ({ ...tab, ...partial })),
      );
    },
    [],
  );

  const tabs = useMemo(() => {
    const out: Record<string, FileAccountViewState> = {};
    for (const [acct, ws] of Object.entries(workspaces)) {
      const t = ws.tabs.find((x) => x.id === ws.activeTabId) ?? ws.tabs[0];
      if (t) out[acct] = t;
    }
    return out;
  }, [workspaces]);

  const activeWorkspace = workspaces[activeAccount] ?? null;
  const activeTab = useMemo(() => {
    if (!activeWorkspace) return null;
    return (
      activeWorkspace.tabs.find((t) => t.id === activeWorkspace.activeTabId) ??
      activeWorkspace.tabs[0] ??
      null
    );
  }, [activeWorkspace]);

  const value = useMemo<FileManagerContextValue>(
    () => ({
      accounts,
      defaultAccount,
      hydrated,
      openAccounts,
      activeAccount,
      idleTimeoutHours,
      workspaces,
      activeWorkspace,
      tabs,
      activeTab,
      openAccount,
      closeAccount,
      setActiveAccount,
      reorderAccounts,
      openFolderTab,
      closeFolderTab,
      duplicateFolderTab,
      closeOtherFolderTabs,
      setActiveFolderTab,
      reorderFolderTabs,
      navigate,
      goBack,
      goForward,
      goUp,
      updateView,
      touchActivity,
      setIdleTimeoutHours,
      resetAllToHome,
      refreshAccounts,
      uploads,
      lastUploadCompletedAt,
      queueUploads,
      cancelUpload,
      dismissUpload,
      clearFinishedUploads,
      clipboard,
      copyToClipboard,
      clearClipboard,
      getActiveClipboard,
    }),
    [
      accounts,
      defaultAccount,
      hydrated,
      openAccounts,
      activeAccount,
      idleTimeoutHours,
      workspaces,
      activeWorkspace,
      tabs,
      activeTab,
      openAccount,
      closeAccount,
      setActiveAccount,
      reorderAccounts,
      openFolderTab,
      closeFolderTab,
      duplicateFolderTab,
      closeOtherFolderTabs,
      setActiveFolderTab,
      reorderFolderTabs,
      navigate,
      goBack,
      goForward,
      goUp,
      updateView,
      touchActivity,
      setIdleTimeoutHours,
      resetAllToHome,
      refreshAccounts,
      uploads,
      lastUploadCompletedAt,
      queueUploads,
      cancelUpload,
      dismissUpload,
      clearFinishedUploads,
      clipboard,
      copyToClipboard,
      getActiveClipboard,
    ],
  );

  return <FileManagerContext.Provider value={value}>{children}</FileManagerContext.Provider>;
}

export function useFileManager(): FileManagerContextValue {
  const ctx = useContext(FileManagerContext);
  if (!ctx) throw new Error('useFileManager must be used within FileManagerProvider');
  return ctx;
}
