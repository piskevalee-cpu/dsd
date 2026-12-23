import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronRight,
  ClipboardPaste,
  Container,
  Copy,
  Download,
  Eye,
  EyeOff,
  File,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  LayoutGrid,
  List,
  Minus,
  Move,
  Pencil,
  Plus,
  RefreshCw,
  Scissors,
  Search,
  Trash2,
  Upload,
  User,
  X,
} from 'lucide-react';
import { ContainerFilePicker } from '../components/ContainerFilePicker';
import { containerKey, filesBase, isContainerKey } from '../lib/fileSource';
import { isContainerRunning } from '../lib/container';
import { api, getErrorMessage } from '../lib/api';
import { classNames, formatBytes } from '../lib/format';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import {
  Button,
  EmptyState,
  IconButton,
  Modal,
  Notice,
  Skeleton,
  copyText,
} from '../components/ui';
import { useFileManager } from '../contexts/FileManagerContext';
import type {
  ContainerInfo,
  FileEntry,
  FileListResponse,
  FilePreviewResponse,
  FileSortKey,
} from '../types';

/* ------------------------------------------------------------------ */
/* Constants & helpers                                                 */
/* ------------------------------------------------------------------ */

// Exact drag hover & spring-load timings from `gelenmedya/rustyfiles` (MIT):
// - `crates/rf-app/src/workspace.rs` (`DRAG_HOVER_MS`)
// - `crates/rf-app/src/spring_load.rs` (`SPRING_DELAY`, `SPRING_SLOP`)
const DRAG_HOVER_MS = 500;
const SPRING_DELAY_MS = 700;
const SPRING_SLOP_PX = 6;
const INTERNAL_DRAG_MIME = 'application/x-dsd-files';
const TAB_DRAG_MIME = 'application/x-dsd-tab';
const ACCT_DRAG_MIME = 'application/x-dsd-account';
const UI_SCALE_KEY = 'dsd.fileManager.uiScale';

type FileUiScale = 'sm' | 'md' | 'lg';
const UI_SCALE_ORDER: FileUiScale[] = ['sm', 'md', 'lg'];
const UI_SCALE_LABEL: Record<FileUiScale, string> = { sm: 'S', md: 'M', lg: 'L' };
const UI_SCALE_STYLES: Record<
  FileUiScale,
  {
    rowHeight: string;
    rowText: string;
    rowIcon: string;
    rowThumb: string;
    gridCols: string;
    gridThumbH: string;
    gridFolder: string;
    gridIcon: string;
    gridText: string;
    gridMeta: string;
  }
> = {
  sm: {
    rowHeight: 'h-10',
    rowText: 'text-xs',
    rowIcon: 'size-4',
    rowThumb: 'size-6',
    gridCols: 'grid-cols-[repeat(auto-fill,minmax(144px,1fr))]',
    gridThumbH: 'h-24',
    gridFolder: 'size-10',
    gridIcon: 'size-8',
    gridText: 'text-xs',
    gridMeta: 'text-[11px]',
  },
  md: {
    rowHeight: 'h-12',
    rowText: 'text-sm',
    rowIcon: 'size-5',
    rowThumb: 'size-8',
    gridCols: 'grid-cols-[repeat(auto-fill,minmax(184px,1fr))]',
    gridThumbH: 'h-36',
    gridFolder: 'size-12',
    gridIcon: 'size-10',
    gridText: 'text-sm',
    gridMeta: 'text-xs',
  },
  lg: {
    rowHeight: 'h-16',
    rowText: 'text-[15px]',
    rowIcon: 'size-6',
    rowThumb: 'size-12',
    gridCols: 'grid-cols-[repeat(auto-fill,minmax(232px,1fr))]',
    gridThumbH: 'h-48',
    gridFolder: 'size-16',
    gridIcon: 'size-12',
    gridText: 'text-[15px]',
    gridMeta: 'text-xs',
  },
};

function loadUiScale(): FileUiScale {
  try {
    const raw = window.localStorage.getItem(UI_SCALE_KEY);
    if (raw === 'sm' || raw === 'md' || raw === 'lg') return raw;
  } catch {
    // ignore
  }
  return 'sm';
}

interface InternalDragPayload {
  sourceAccount: string;
  paths: string[];
}

function tabBaseName(path: string): string {
  const clean = path.replace(/\/+$/, '');
  if (!clean || clean === '/') return '/';
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) || '/' : clean;
}

function rawUrl(account: string, path: string, download: boolean): string {
  const p = new URLSearchParams({ account, path, download: download ? '1' : '0' });
  return `${filesBase(account)}/raw?${p.toString()}`;
}

function listUrl(
  account: string,
  path: string,
  showHidden: boolean,
  sortKey: FileSortKey,
  sortDir: 'asc' | 'desc',
  q: string,
): string {
  const p = new URLSearchParams({
    account,
    path,
    show_hidden: showHidden ? '1' : '0',
    sort: sortKey,
    dir: sortDir,
  });
  if (q.trim()) p.set('q', q.trim());
  return `${filesBase(account)}/list?${p.toString()}`;
}

function formatSize(bytes: number, partial?: boolean): string {
  const text = formatBytes(bytes);
  return partial ? `≥ ${text}` : text;
}

function formatModified(ms: number): string {
  if (!ms) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function parentPath(path: string): string {
  if (path === '/' || !path) return '/';
  const idx = path.lastIndexOf('/');
  return idx <= 0 ? '/' : path.slice(0, idx);
}

function canDropInternalIntoDir(
  payload: InternalDragPayload | null,
  destAccount: string,
  destPath: string,
): boolean {
  if (!payload || payload.paths.length === 0) return false;
  if (payload.sourceAccount !== destAccount && (isContainerKey(payload.sourceAccount) || isContainerKey(destAccount))) {
    return false;
  }
  const cleanDest = destPath === '/' ? '/' : destPath.replace(/\/+$/, '');
  return payload.paths.some((p) => {
    const cleanSrc = p === '/' ? '/' : p.replace(/\/+$/, '');
    if (cleanSrc === cleanDest) return false;
    if (cleanDest.startsWith(`${cleanSrc}/`)) return false;
    if (payload.sourceAccount === destAccount && parentPath(cleanSrc) === cleanDest) return false;
    return true;
  });
}

function segmentsOf(path: string): Array<{ label: string; path: string }> {
  const out: Array<{ label: string; path: string }> = [{ label: '/', path: '/' }];
  if (!path || path === '/') return out;
  const parts = path.split('/').filter(Boolean);
  let cur = '';
  for (const part of parts) {
    cur += `/${part}`;
    out.push({ label: part, path: cur });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

export function FilesPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const toast = useToast();
  const confirm = useConfirm();
  const {
    accounts,
    defaultAccount,
    hydrated,
    openAccounts,
    activeAccount,
    workspaces,
    activeWorkspace,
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
    queueUploads,
    lastUploadCompletedAt,
    clipboard,
    copyToClipboard,
    clearClipboard,
    getActiveClipboard,
  } = useFileManager();

  const containerActive = isContainerKey(activeAccount);
  const [containers, setContainers] = useState<ContainerInfo[] | null>(null);
  const [containerError, setContainerError] = useState<string | null>(null);
  const [containersNonce, setContainersNonce] = useState(0);
  const refreshContainers = () => setContainersNonce((n) => n + 1);
  useEffect(() => {
    const controller = new AbortController();
    setContainerError(null);
    api<{ containers: ContainerInfo[] }>('/api/containers', { signal: controller.signal })
      .then((res) => setContainers(res.containers))
      .catch((err) => { if (!controller.signal.aborted) setContainerError(getErrorMessage(err)); });
    return () => controller.abort();
  }, [containersNonce]);
  const byKey = useMemo(() => new Map(
    containers?.map((c) => [containerKey(c.runtime_id, c.id), c]),
  ), [containers]);

  useEffect(() => {
    if (!hydrated || !searchParams.size) return;
    const runtime = searchParams.get('runtime_id');
    const id = searchParams.get('container_id');
    const path = searchParams.get('path');
    if (runtime !== null || id !== null) {
      openAccount(containerKey(runtime ?? '', id ?? ''), path || '/');
    } else if (searchParams.has('account') || path) {
      openAccount(searchParams.get('account') || activeAccount || defaultAccount, path || undefined);
    }
    setSearchParams({}, { replace: true });
  }, [hydrated, searchParams, activeAccount, defaultAccount, openAccount, setSearchParams]);

  const accountStrip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    accountStrip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeAccount, hydrated]);

  const tab = activeTab;
  const currentPath = tab?.currentPath ?? '/';
  const viewMode = tab?.viewMode ?? 'list';
  const sortKey = tab?.sortKey ?? 'name';
  const sortDir = tab?.sortDir ?? 'asc';
  const showHidden = tab?.showHidden ?? false;

  /* Listing */
  const [listing, setListing] = useState<{ path: string; data: FileListResponse } | null>(null);
  const data = listing?.data.account === activeAccount && listing.path === currentPath ? listing.data : null;
  const changeReason = !containerActive ? undefined
    : !data ? 'Waiting for container filesystem'
    : !data.writable ? 'Read-only filesystem'
    : !data.running ? 'Requires a running container'
    : !data.can_modify ? 'Requires local access to the container process'
    : undefined;
  const mount = data?.mounts?.filter((m) => currentPath === m.path || currentPath.startsWith(`${m.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0];
  const entryReason = (entry: FileEntry) => changeReason || (
    data?.mounts?.some((m) => m.path === entry.path || m.path.startsWith(`${entry.path}/`))
      ? 'Cannot modify a mount point or its parent'
      : undefined
  );
  const writable = !containerActive || Boolean(data?.writable);
  const copyOnly = containerActive && !data?.can_modify;
  const uploadInput = useRef<HTMLInputElement>(null);
  const loadingRef = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const refreshListing = useCallback(() => setRefreshNonce((n) => n + 1), []);

  const [uiScale, setUiScale] = useState<FileUiScale>(loadUiScale);
  const scaleIdx = UI_SCALE_ORDER.indexOf(uiScale);
  const scaleStyle = UI_SCALE_STYLES[uiScale];
  const changeUiScale = useCallback((next: FileUiScale) => {
    setUiScale(next);
    try {
      window.localStorage.setItem(UI_SCALE_KEY, next);
    } catch {
      // ignore
    }
  }, []);

  const [filterInput, setFilterInput] = useState('');
  const [debouncedFilter, setDebouncedFilter] = useState('');
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedFilter(filterInput), 150);
    return () => window.clearTimeout(t);
  }, [filterInput]);

  useEffect(() => {
    setFilterInput('');
    setDebouncedFilter('');
  }, [activeAccount, activeTab?.id]);

  const fetchSeqRef = useRef(0);
  useEffect(() => {
    if (!activeAccount || !tab || searchParams.has('container_id') || searchParams.has('runtime_id')) return;
    const seq = ++fetchSeqRef.current;
    const controller = new AbortController();
    loadingRef.current = controller;
    setLoading(true);
    setListError(null);
    api<FileListResponse>(
      listUrl(activeAccount, currentPath, showHidden, sortKey, sortDir, debouncedFilter),
      { signal: controller.signal },
    )
      .then((res) => {
        if (seq !== fetchSeqRef.current) return;
        setListing({ path: currentPath, data: res });
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (seq !== fetchSeqRef.current) return;
        setListing(null);
        setListError(getErrorMessage(err));
      })
      .finally(() => {
        if (seq === fetchSeqRef.current) setLoading(false);
      });
    return () => controller.abort();
  }, [activeAccount, tab?.id, currentPath, showHidden, sortKey, sortDir, debouncedFilter, refreshNonce, lastUploadCompletedAt, searchParams]);

  const entries = data?.entries ?? [];
  const totalSizeBytes = data?.total_size_bytes ?? 0;

  /* Selection & preview (single focus + Windows-style multi-select) */
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const selectedPathsRef = useRef<Set<string>>(selectedPaths);
  selectedPathsRef.current = selectedPaths;
  const lastAnchorPathRef = useRef<string | null>(null);
  const scrollPaneRef = useRef<HTMLDivElement>(null);
  const marqueeActiveRef = useRef(false);
  const suppressClickRef = useRef(false);
  const lastTapRef = useRef<{ path: string; t: number } | null>(null);
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] = useState<FilePreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [imageDims, setImageDims] = useState<{ w: number; h: number } | null>(null);

  const selectedEntry = useMemo(
    () => entries.find((e) => e.path === selectedPath) ?? null,
    [entries, selectedPath],
  );
  const selectedEntries = useMemo(
    () => entries.filter((e) => selectedPaths.has(e.path)),
    [entries, selectedPaths],
  );
  const selectedTotalBytes = useMemo(
    () => selectedEntries.reduce((acc, e) => acc + (e.size || 0), 0),
    [selectedEntries],
  );
  const imageEntries = useMemo(
    () => entries.filter((e) => e.is_image && e.kind === 'file'),
    [entries],
  );

  useEffect(() => {
    setSelectedPath(null);
    setSelectedPaths(new Set());
    lastAnchorPathRef.current = null;
    setPreviewOpen(false);
    setMarquee(null);
  }, [activeAccount, activeTab?.id, currentPath]);

  useEffect(() => {
    if (!previewOpen || !selectedEntry || !activeAccount) {
      setPreviewData(null);
      setPreviewError(null);
      return;
    }
    setImageDims(null);
    const controller = new AbortController();
    setPreviewData(null);
    setPreviewLoading(true);
    setPreviewError(null);
    const params = new URLSearchParams({ account: activeAccount, path: selectedEntry.path });
    api<FilePreviewResponse>(`${filesBase(activeAccount)}/preview?${params.toString()}`, {
      signal: controller.signal,
    })
      .then((res) => { if (!controller.signal.aborted) setPreviewData(res); })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setPreviewError(getErrorMessage(err));
      })
      .finally(() => { if (!controller.signal.aborted) setPreviewLoading(false); });
    return () => controller.abort();
  }, [previewOpen, selectedEntry, activeAccount]);

  const selectEntry = useCallback(
    (entry: FileEntry, openPreview?: boolean, ev?: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }) => {
      touchActivity();
      if (ev?.shiftKey && lastAnchorPathRef.current) {
        const anchorIdx = entries.findIndex((x) => x.path === lastAnchorPathRef.current);
        const curIdx = entries.findIndex((x) => x.path === entry.path);
        if (anchorIdx !== -1 && curIdx !== -1) {
          const [lo, hi] = anchorIdx < curIdx ? [anchorIdx, curIdx] : [curIdx, anchorIdx];
          const next = new Set(ev.ctrlKey || ev.metaKey ? selectedPaths : []);
          for (let i = lo; i <= hi; i += 1) next.add(entries[i].path);
          setSelectedPaths(next);
          setSelectedPath(entry.path);
          setPreviewOpen(false);
          return;
        }
      }
      if (ev?.ctrlKey || ev?.metaKey) {
        const next = new Set(selectedPaths);
        if (next.has(entry.path)) {
          next.delete(entry.path);
          setSelectedPath(next.size > 0 ? Array.from(next)[next.size - 1] : null);
        } else {
          next.add(entry.path);
          setSelectedPath(entry.path);
          lastAnchorPathRef.current = entry.path;
        }
        setSelectedPaths(next);
        setPreviewOpen(false);
        return;
      }
      setSelectedPath(entry.path);
      setSelectedPaths(new Set([entry.path]));
      lastAnchorPathRef.current = entry.path;
      if (openPreview === true) setPreviewOpen(true);
      else if (openPreview === false) setPreviewOpen(false);
      else if (entry.kind !== 'dir') setPreviewOpen(true);
    },
    [entries, selectedPaths, touchActivity],
  );

  // Long-press-and-drag marquee for touch: press & hold 400ms without moving,
  // then drag across entries to range-select them (auto-scrolls at the pane
  // edges). Normal touch scrolling is untouched — the pane's touch-action is
  // only disabled while the drag-selection is active.
  const touchSelRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    timer: number | null;
    active: boolean;
    base: Set<string>;
    raf: number | null;
  } | null>(null);

  const handlePanePointerDownTouch = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
      const pane = scrollPaneRef.current;
      if (!pane) return;
      const target = e.target as HTMLElement | null;
      if (!target || target.closest('button, input, textarea, select, a, thead, [role="menuitem"]')) return;
      const state = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        timer: null as number | null,
        active: false,
        base: new Set(selectedPathsRef.current),
        raf: null as number | null,
      };
      touchSelRef.current = state;
      state.timer = window.setTimeout(() => {
        if (touchSelRef.current !== state) return;
        state.active = true;
        pane.style.touchAction = 'none';
        marqueeActiveRef.current = true;
        setPreviewOpen(false);
        touchActivity();
        try {
          navigator.vibrate?.(12);
        } catch {
          // ignore
        }
        const entryEl = document.elementFromPoint(state.startX, state.startY)?.closest('[data-file-path]') as HTMLElement | null;
        const startPath = entryEl?.dataset.filePath;
        if (startPath) {
          state.base = new Set(state.base);
          state.base.add(startPath);
          setSelectedPaths(new Set(state.base));
          setSelectedPath(startPath);
          lastAnchorPathRef.current = startPath;
        }
      }, 400);
    },
    [touchActivity],
  );

  const updateTouchSelection = useCallback((clientX: number, clientY: number) => {
    const pane = scrollPaneRef.current;
    const state = touchSelRef.current;
    if (!pane || !state?.active) return;
    const rect = pane.getBoundingClientRect();
    const curX = Math.max(0, Math.min(pane.scrollWidth, clientX - rect.left + pane.scrollLeft));
    const curY = Math.max(0, Math.min(pane.scrollHeight, clientY - rect.top + pane.scrollTop));
    const startX = state.startX - rect.left + pane.scrollLeft;
    const startY = state.startY - rect.top + pane.scrollTop;
    const left = Math.min(startX, curX);
    const top = Math.min(startY, curY);
    const width = Math.abs(curX - startX);
    const height = Math.abs(curY - startY);
    setMarquee({ left, top, width, height });
    const viewLeft = rect.left + (left - pane.scrollLeft);
    const viewTop = rect.top + (top - pane.scrollTop);
    const viewRight = viewLeft + Math.max(1, width);
    const viewBottom = viewTop + Math.max(1, height);
    const next = new Set(state.base);
    let lastHit: string | null = null;
    pane.querySelectorAll<HTMLElement>('[data-file-path]').forEach((el) => {
      const path = el.dataset.filePath;
      if (!path) return;
      const r = el.getBoundingClientRect();
      if (r.left < viewRight && r.right > viewLeft && r.top < viewBottom && r.bottom > viewTop) {
        next.add(path);
        lastHit = path;
      }
    });
    setSelectedPaths(next);
    if (lastHit) setSelectedPath(lastHit);
  }, []);

  const handlePanePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const state = touchSelRef.current;
      const pane = scrollPaneRef.current;
      if (!state || !pane || e.pointerId !== state.pointerId) return;
      if (!state.active) {
        if (Math.abs(e.clientX - state.startX) > 12 || Math.abs(e.clientY - state.startY) > 12) {
          if (state.timer !== null) window.clearTimeout(state.timer);
          state.timer = null;
          touchSelRef.current = null; // user is scrolling
        }
        return;
      }
      updateTouchSelection(e.clientX, e.clientY);
      if (state.raf === null) {
        const step = () => {
          if (touchSelRef.current !== state || !state.active) return;
          const rect = pane.getBoundingClientRect();
          const edge = 44;
          let dy = 0;
          // last known finger Y is tracked via the marquee start offset math;
          // use the pane-relative pointer position from the last move event
          // stored on the element dataset by the move handler below.
          const y = Number(pane.dataset.touchY ?? rect.bottom);
          if (y < rect.top + edge) dy = -Math.ceil(((rect.top + edge - y) / edge) * 14);
          else if (y > rect.bottom - edge) dy = Math.ceil(((y - (rect.bottom - edge)) / edge) * 14);
          if (dy !== 0) {
            pane.scrollTop += dy;
            updateTouchSelection(state.startX + (Number(pane.dataset.touchDX ?? 0)), y);
          }
          state.raf = window.requestAnimationFrame(step);
        };
        state.raf = window.requestAnimationFrame(step);
      }
      pane.dataset.touchY = String(e.clientY);
      pane.dataset.touchDX = String(e.clientX - state.startX);
    },
    [updateTouchSelection],
  );

  const endTouchSelection = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const state = touchSelRef.current;
    const pane = scrollPaneRef.current;
    if (!state || e.pointerId !== state.pointerId) return;
    if (state.timer !== null) window.clearTimeout(state.timer);
    if (state.raf !== null) window.cancelAnimationFrame(state.raf);
    touchSelRef.current = null;
    if (pane) {
      pane.style.touchAction = '';
      delete pane.dataset.touchY;
      delete pane.dataset.touchDX;
    }
    if (state.active) {
      marqueeActiveRef.current = false;
      setMarquee(null);
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
  }, []);

  // Windows Explorer-style rubber-band / marquee multi-object selector.
  // Works on empty canvas AND on any universal (non-handle) part of a file row/tile.
  // Only the icon/name handle (`[data-drag-handle="true"]`) initiates file drag.
  const handlePanePointerDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const pane = scrollPaneRef.current;
      if (!pane) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      // Ignore clicks on buttons, inputs, links, headers, menu items, or the file's drag handle (icon/name).
      if (target.closest('button, input, textarea, select, a, thead, [role="menuitem"], [data-drag-handle="true"]')) return;
      const onItem = Boolean(target.closest('[data-file-path]'));
      // Ignore scrollbar clicks.
      const paneRect = pane.getBoundingClientRect();
      if (e.clientX >= paneRect.left + pane.clientWidth || e.clientY >= paneRect.top + pane.clientHeight) return;

      const additive = e.ctrlKey || e.metaKey || e.shiftKey;
      const baseSelection = additive ? new Set(selectedPaths) : new Set<string>();
      const startContentX = e.clientX - paneRect.left + pane.scrollLeft;
      const startContentY = e.clientY - paneRect.top + pane.scrollTop;
      let latestClientX = e.clientX;
      let latestClientY = e.clientY;
      let started = false;
      let autoScrollRaf: number | null = null;

      e.preventDefault();

      const updateSelection = () => {
        const rect = pane.getBoundingClientRect();
        const curContentX = Math.max(0, Math.min(pane.scrollWidth, latestClientX - rect.left + pane.scrollLeft));
        const curContentY = Math.max(0, Math.min(pane.scrollHeight, latestClientY - rect.top + pane.scrollTop));
        const left = Math.min(startContentX, curContentX);
        const top = Math.min(startContentY, curContentY);
        const width = Math.abs(curContentX - startContentX);
        const height = Math.abs(curContentY - startContentY);

        if (!started) {
          if (width < 4 && height < 4) return;
          started = true;
          marqueeActiveRef.current = true;
          setPreviewOpen(false);
        }

        setMarquee({ left, top, width, height });

        // Compute marquee rect in viewport coordinates for accurate hit-testing across list & grid.
        const viewLeft = rect.left + (left - pane.scrollLeft);
        const viewTop = rect.top + (top - pane.scrollTop);
        const viewRight = viewLeft + Math.max(1, width);
        const viewBottom = viewTop + Math.max(1, height);

        const next = new Set(baseSelection);
        let lastHit: string | null = null;
        const items = pane.querySelectorAll<HTMLElement>('[data-file-path]');
        items.forEach((el) => {
          const path = el.dataset.filePath;
          if (!path) return;
          const r = el.getBoundingClientRect();
          const overlaps = r.left < viewRight && r.right > viewLeft && r.top < viewBottom && r.bottom > viewTop;
          if (overlaps) {
            if (additive && baseSelection.has(path) && (e.ctrlKey || e.metaKey)) next.delete(path);
            else next.add(path);
            lastHit = path;
          }
        });
        setSelectedPaths(next);
        if (lastHit) setSelectedPath(lastHit);
        else if (!additive && next.size === 0) setSelectedPath(null);
      };

      const stepAutoScroll = () => {
        if (!marqueeActiveRef.current) return;
        const rect = pane.getBoundingClientRect();
        const edge = 36;
        let dy = 0;
        if (latestClientY < rect.top + edge) dy = -Math.ceil(((rect.top + edge - latestClientY) / edge) * 14);
        else if (latestClientY > rect.bottom - edge) dy = Math.ceil(((latestClientY - (rect.bottom - edge)) / edge) * 14);
        if (dy !== 0) {
          pane.scrollTop += dy;
          updateSelection();
        }
        autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
      };

      const onMove = (ev: MouseEvent) => {
        latestClientX = ev.clientX;
        latestClientY = ev.clientY;
        const wasStarted = started;
        updateSelection();
        if (!wasStarted && started) {
          autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
        }
      };

      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        if (autoScrollRaf !== null) {
          window.cancelAnimationFrame(autoScrollRaf);
          autoScrollRaf = null;
        }
        if (started) {
          marqueeActiveRef.current = false;
          setMarquee(null);
          suppressClickRef.current = true;
          window.setTimeout(() => {
            suppressClickRef.current = false;
          }, 0);
        } else if (!additive && !onItem) {
          setSelectedPaths(new Set());
          setSelectedPath(null);
          setPreviewOpen(false);
        }
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [selectedPaths],
  );

  const openEntry = useCallback(
    (entry: FileEntry) => {
      touchActivity();
      if (entry.kind === 'dir') {
        navigate(activeAccount, entry.path);
      } else {
        setSelectedPath(entry.path);
        setPreviewOpen(true);
      }
    },
    [activeAccount, navigate, touchActivity],
  );

  // Touch tap model (coarse pointers only; mouse keeps Explorer semantics):
  // single tap selects without opening the preview, a second tap within
  // 350ms on the same entry opens it, and taps toggle while a multi-selection
  // is active. Desktop double-click still opens via onDoubleClick.
  const handleEntryTap = useCallback(
    (entry: FileEntry, ev?: React.MouseEvent) => {
      if (suppressClickRef.current) return;
      if (!window.matchMedia('(pointer: coarse)').matches) {
        selectEntry(entry, undefined, ev);
        return;
      }
      const now = Date.now();
      const last = lastTapRef.current;
      if (last && last.path === entry.path && now - last.t < 350) {
        lastTapRef.current = null;
        openEntry(entry);
        return;
      }
      lastTapRef.current = { path: entry.path, t: now };
      touchActivity();
      if (selectedPathsRef.current.size > 1) {
        const next = new Set(selectedPathsRef.current);
        if (next.has(entry.path)) next.delete(entry.path);
        else next.add(entry.path);
        setSelectedPaths(next);
        setSelectedPath(next.has(entry.path) ? entry.path : (Array.from(next)[next.size - 1] ?? null));
        setPreviewOpen(false);
        return;
      }
      selectEntry(entry, false);
    },
    [openEntry, selectEntry, touchActivity],
  );


  const stepImage = useCallback(
    (delta: number) => {
      if (imageEntries.length < 2 || !selectedEntry) return;
      const idx = imageEntries.findIndex((e) => e.path === selectedEntry.path);
      if (idx < 0) return;
      const next = imageEntries[(idx + delta + imageEntries.length) % imageEntries.length];
      setSelectedPath(next.path);
      setPreviewOpen(true);
    },
    [imageEntries, selectedEntry],
  );

  /* Path editing */
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = breadcrumbRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [currentPath]);

  const [pathEditing, setPathEditing] = useState(false);
  const [pathDraft, setPathDraft] = useState('');
  const pathInputRef = useRef<HTMLInputElement>(null);

  const beginPathEdit = useCallback(() => {
    setPathDraft(currentPath);
    setPathEditing(true);
    window.requestAnimationFrame(() => {
      pathInputRef.current?.focus();
      pathInputRef.current?.select();
    });
  }, [currentPath]);

  const commitPathEdit = useCallback(() => {
    const target = pathDraft.trim();
    if (target) {
      touchActivity();
      navigate(activeAccount, target.startsWith('/') ? target : `/${target}`);
    }
    setPathEditing(false);
  }, [activeAccount, navigate, pathDraft, touchActivity]);

  /* Context menus */
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; entry: FileEntry } | null>(null);
  const [paneContextMenu, setPaneContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [tabContextMenu, setTabContextMenu] = useState<{ x: number; y: number; tabId: string; path: string } | null>(null);
  useEffect(() => {
    if (!contextMenu && !paneContextMenu && !tabContextMenu) return;
    const close = () => {
      setContextMenu(null);
      setPaneContextMenu(null);
      setTabContextMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [contextMenu, paneContextMenu, tabContextMenu]);

  /* Modals: new folder / rename / move-copy */
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);

  const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renaming, setRenaming] = useState(false);

  const [moveTarget, setMoveTarget] = useState<FileEntry | null>(null);
  const [moveDest, setMoveDest] = useState('');
  const [moving, setMoving] = useState(false);
  const [opMode, setOpMode] = useState<'move' | 'copy'>('move');

  useEffect(() => {
    setContextMenu(null);
    setPaneContextMenu(null);
    setTabContextMenu(null);
    setNewFolderOpen(false);
    setRenameTarget(null);
    setMoveTarget(null);
    setPathEditing(false);
  }, [activeAccount, currentPath]);

  const openRename = useCallback((entry: FileEntry) => {
    setContextMenu(null);
    setRenameTarget(entry);
    setRenameValue(entry.name);
  }, []);

  const openMove = useCallback(
    (entry: FileEntry, mode: 'move' | 'copy') => {
      setContextMenu(null);
      setOpMode(mode);
      setMoveTarget(entry);
      setMoveDest(currentPath);
    },
    [currentPath],
  );

  const submitMkdir = useCallback(async () => {
    const name = newFolderName.trim();
    if (!name || creatingFolder) return;
    setCreatingFolder(true);
    try {
      await api(`${filesBase(activeAccount)}/mkdir`, {
        method: 'POST',
        body: { account: activeAccount, path: currentPath, name },
      });
      touchActivity();
      toast.success('Folder created', name);
      setNewFolderOpen(false);
      setNewFolderName('');
      refreshListing();
    } catch (err) {
      toast.error('Could not create folder', getErrorMessage(err));
    } finally {
      setCreatingFolder(false);
    }
  }, [activeAccount, currentPath, creatingFolder, newFolderName, refreshListing, toast, touchActivity]);

  const submitRename = useCallback(async () => {
    const next = renameValue.trim();
    if (!renameTarget || !next || renaming) return;
    if (next === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    setRenaming(true);
    try {
      const res = await api<{ path: string }>(`${filesBase(activeAccount)}/rename`, {
        method: 'POST',
        body: { account: activeAccount, path: renameTarget.path, new_name: next },
      });
      touchActivity();
      toast.success('Renamed', next);
      setRenameTarget(null);
      if (selectedPath === renameTarget.path) setSelectedPath(res.path);
      refreshListing();
    } catch (err) {
      toast.error('Rename failed', getErrorMessage(err));
    } finally {
      setRenaming(false);
    }
  }, [activeAccount, renameTarget, renameValue, renaming, refreshListing, selectedPath, toast, touchActivity]);

  const submitMove = useCallback(async () => {
    const dest = moveDest.trim();
    if (!moveTarget || !dest || moving) return;
    setMoving(true);
    try {
      await api(`${filesBase(activeAccount)}/${opMode}`, {
        method: 'POST',
        body: { account: activeAccount, paths: [moveTarget.path], destination: dest },
      });
      touchActivity();
      toast.success(opMode === 'copy' ? 'Copied' : 'Moved', `${moveTarget.name} → ${dest}`);
      setMoveTarget(null);
      refreshListing();
    } catch (err) {
      toast.error(opMode === 'copy' ? 'Copy failed' : 'Move failed', getErrorMessage(err));
    } finally {
      setMoving(false);
    }
  }, [activeAccount, moveDest, moveTarget, moving, opMode, refreshListing, toast, touchActivity]);

  const deleteEntry = useCallback(
    async (entry: FileEntry) => {
      setContextMenu(null);
      const ok = await confirm({
        title: `Delete ${entry.name}?`,
        description: [
          entry.kind === 'dir'
            ? `This permanently deletes ${entry.path} and everything inside it.`
            : `This permanently deletes ${entry.path}.`,
          mount && 'This also affects data stored outside the container.',
        ].filter(Boolean).join(' '),
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
      try {
        await api(`${filesBase(activeAccount)}/delete`, {
          method: 'POST',
          body: { account: activeAccount, paths: [entry.path] },
        });
        touchActivity();
        toast.success('Deleted', entry.name);
        if (selectedPath === entry.path) {
          setSelectedPath(null);
          setPreviewOpen(false);
        }
        refreshListing();
      } catch (err) {
        toast.error('Delete failed', getErrorMessage(err));
      }
    },
    [activeAccount, confirm, mount, refreshListing, selectedPath, toast, touchActivity],
  );

  const downloadEntry = useCallback(
    (entry: FileEntry) => {
      setContextMenu(null);
      const a = document.createElement('a');
      a.href = rawUrl(activeAccount, entry.path, true);
      a.download = entry.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
    },
    [activeAccount],
  );

  const copyEntryToClipboard = useCallback(
    (entry?: FileEntry) => {
      setContextMenu(null);
      const liveSel = selectedPathsRef.current;
      const targets = entry
        ? (liveSel.has(entry.path) && liveSel.size > 1 ? Array.from(liveSel) : [entry.path])
        : Array.from(liveSel);
      if (targets.length === 0) return;
      if (containerActive) {
        const bad = targets.some((p) => {
          const found = entries.find((e) => e.path === p);
          return found && !['dir', 'file'].includes(found.kind);
        });
        if (bad) {
          toast.error('Copy unavailable', 'Cannot copy links or special files');
          return;
        }
      }
      copyToClipboard(activeAccount, targets);
      toast.success(`Copied ${targets.length} item${targets.length > 1 ? 's' : ''}`);
    },
    [activeAccount, containerActive, copyToClipboard, entries, toast],
  );

  const cutEntryToClipboard = useCallback(
    (entry?: FileEntry) => {
      setContextMenu(null);
      const liveSel = selectedPathsRef.current;
      const targets = entry
        ? (liveSel.has(entry.path) && liveSel.size > 1 ? Array.from(liveSel) : [entry.path])
        : Array.from(liveSel);
      if (targets.length === 0) return;
      if (containerActive) {
        const bad = targets.some((p) => {
          const found = entries.find((e) => e.path === p);
          return found && !['dir', 'file'].includes(found.kind);
        });
        if (bad) {
          toast.error('Cut unavailable', 'Cannot cut links or special files');
          return;
        }
      }
      copyToClipboard(activeAccount, targets, 'cut');
      toast.success(`Cut ${targets.length} item${targets.length > 1 ? 's' : ''} — paste to move`);
    },
    [activeAccount, containerActive, copyToClipboard, entries, toast],
  );

  const pasteDisabledReason = useMemo(() => {
    if (!clipboard) return 'Clipboard is empty';
    if (!writable) return changeReason || 'Destination is read-only';
    if (
      clipboard.sourceAccount !== activeAccount &&
      (isContainerKey(clipboard.sourceAccount) || isContainerKey(activeAccount))
    ) {
      return 'Cannot paste across containers';
    }
    return undefined;
  }, [activeAccount, changeReason, clipboard, writable]);

  const pasteFromClipboard = useCallback(
    async (destinationDir: string) => {
      setContextMenu(null);
      setPaneContextMenu(null);
      const active = getActiveClipboard();
      if (!active) return;
      if (
        active.sourceAccount !== activeAccount &&
        (isContainerKey(active.sourceAccount) || isContainerKey(activeAccount))
      ) {
        toast.error('Paste unavailable', 'Choose a destination in the same container.');
        return;
      }
      if (!writable) {
        toast.error('Paste unavailable', changeReason || 'Destination is read-only');
        return;
      }
      const cleanDest = destinationDir === '/' ? '/' : destinationDir.replace(/\/+$/, '');
      const validPaths = active.paths.filter((p) => {
        const cleanSrc = p === '/' ? '/' : p.replace(/\/+$/, '');
        if (cleanDest.startsWith(`${cleanSrc}/`)) return false;
        return true;
      });
      if (validPaths.length === 0) {
        toast.info('Nothing to paste', 'Choose a different folder');
        return;
      }
      const isCut = active.mode === 'cut';
      try {
        await api(`${filesBase(activeAccount)}/${isCut ? 'move' : 'copy'}`, {
          method: 'POST',
          body: { account: activeAccount, paths: validPaths, destination: cleanDest },
        });
        touchActivity();
        toast.success(
          isCut ? `Moved ${validPaths.length} item${validPaths.length > 1 ? 's' : ''}` : `Pasted ${validPaths.length} item${validPaths.length > 1 ? 's' : ''}`,
          cleanDest,
        );
        if (isCut) {
          clearClipboard();
          const moved = new Set(validPaths);
          setSelectedPaths((prev) => {
            const next = new Set(prev);
            moved.forEach((x) => next.delete(x));
            return next;
          });
        }
        refreshListing();
      } catch (err) {
        toast.error(isCut ? 'Move failed' : 'Paste failed', getErrorMessage(err));
      }
    },
    [activeAccount, changeReason, clearClipboard, getActiveClipboard, refreshListing, toast, touchActivity, writable],
  );

  const copyEntryPath = useCallback(
    (entry: FileEntry) => {
      setContextMenu(null);
      void copyText(entry.path).then((ok) => {
        if (ok) toast.success('Path copied', entry.path);
      });
    },
    [toast],
  );

  /* Internal & OS drag & drop + RustyFiles hover-to-open (500ms) + spring-load (700ms) */
  const [dragOverPane, setDragOverPane] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [draggingInternal, setDraggingInternal] = useState<InternalDragPayload | null>(null);
  const [dragCopyMode, setDragCopyMode] = useState(false);
  const [dwellAccount, setDwellAccount] = useState<string | null>(null);
  const [dwellTabId, setDwellTabId] = useState<string | null>(null);
  const [dwellRootPath, setDwellRootPath] = useState<string | null>(null);
  const [springFolder, setSpringFolder] = useState<string | null>(null);
  const [tabDropIdx, setTabDropIdx] = useState<number | null>(null);
  const [acctDropIdx, setAcctDropIdx] = useState<number | null>(null);

  const dragCounterRef = useRef(0);
  const dropTargetRef = useRef<string | null>(null);
  const internalDragRef = useRef<InternalDragPayload | null>(null);
  const tabDragIdxRef = useRef<number | null>(null);
  const acctDragIdxRef = useRef<number | null>(null);
  const acctHoverTimerRef = useRef<number | null>(null);
  const acctHoverKeyRef = useRef<string | null>(null);
  const tabHoverTimerRef = useRef<number | null>(null);
  const tabHoverKeyRef = useRef<string | null>(null);
  const rootHoverTimerRef = useRef<number | null>(null);
  const rootHoverKeyRef = useRef<string | null>(null);
  const springTimerRef = useRef<number | null>(null);
  const springKeyRef = useRef<string | null>(null);
  const springAnchorRef = useRef<{ x: number; y: number } | null>(null);

  const clearAcctDwell = useCallback(() => {
    if (acctHoverTimerRef.current !== null) {
      window.clearTimeout(acctHoverTimerRef.current);
      acctHoverTimerRef.current = null;
    }
    acctHoverKeyRef.current = null;
    setDwellAccount(null);
  }, []);

  const clearTabDwell = useCallback(() => {
    if (tabHoverTimerRef.current !== null) {
      window.clearTimeout(tabHoverTimerRef.current);
      tabHoverTimerRef.current = null;
    }
    tabHoverKeyRef.current = null;
    setDwellTabId(null);
  }, []);

  const clearRootDwell = useCallback(() => {
    if (rootHoverTimerRef.current !== null) {
      window.clearTimeout(rootHoverTimerRef.current);
      rootHoverTimerRef.current = null;
    }
    rootHoverKeyRef.current = null;
    setDwellRootPath(null);
  }, []);

  const clearSpring = useCallback(() => {
    if (springTimerRef.current !== null) {
      window.clearTimeout(springTimerRef.current);
      springTimerRef.current = null;
    }
    springKeyRef.current = null;
    springAnchorRef.current = null;
    setSpringFolder(null);
  }, []);

  const setDropTargetSync = useCallback((next: string | null) => {
    dropTargetRef.current = next;
    setDropTarget(next);
  }, []);

  const resetAllDragState = useCallback(() => {
    dragCounterRef.current = 0;
    dropTargetRef.current = null;
    internalDragRef.current = null;
    tabDragIdxRef.current = null;
    acctDragIdxRef.current = null;
    setDraggingInternal(null);
    setDragCopyMode(false);
    setDragOverPane(false);
    setDropTarget(null);
    setTabDropIdx(null);
    setAcctDropIdx(null);
    clearAcctDwell();
    clearTabDwell();
    clearRootDwell();
    clearSpring();
  }, [clearAcctDwell, clearTabDwell, clearRootDwell, clearSpring]);

  useEffect(() => {
    const onGlobalDragEnd = () => resetAllDragState();
    window.addEventListener('dragend', onGlobalDragEnd);
    window.addEventListener('drop', onGlobalDragEnd);
    return () => {
      window.removeEventListener('dragend', onGlobalDragEnd);
      window.removeEventListener('drop', onGlobalDragEnd);
      clearAcctDwell();
      clearTabDwell();
      clearRootDwell();
      clearSpring();
    };
  }, [resetAllDragState, clearAcctDwell, clearTabDwell, clearRootDwell, clearSpring]);

  const hasExternalFiles = (e: DragEvent) =>
    Array.from(e.dataTransfer.types ?? []).includes('Files');

  const isFileDrag = (e: DragEvent) =>
    Boolean(internalDragRef.current) ||
    Array.from(e.dataTransfer.types ?? []).includes(INTERNAL_DRAG_MIME) ||
    hasExternalFiles(e);

  const readInternalPayload = (e: DragEvent): InternalDragPayload | null => {
    if (internalDragRef.current) return internalDragRef.current;
    try {
      const raw = e.dataTransfer.getData(INTERNAL_DRAG_MIME);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as InternalDragPayload;
      if (parsed && Array.isArray(parsed.paths) && parsed.paths.length > 0) return parsed;
    } catch {
      // ignore
    }
    return null;
  };

  const transferItems = useCallback(
    async ({ paths, sourceAccount }: InternalDragPayload, destination: string, destAccount: string, mode: 'move' | 'copy') => {
      if (sourceAccount !== destAccount && (isContainerKey(sourceAccount) || isContainerKey(destAccount))) {
        toast.error('Transfer unavailable', 'Choose a destination in the same container.');
        return;
      }
      if (paths.length === 0) return;
      const cleanDest = destination === '/' ? '/' : destination.replace(/\/+$/, '');
      const validPaths = paths.filter((p) => {
        const cleanSrc = p === '/' ? '/' : p.replace(/\/+$/, '');
        if (cleanSrc === cleanDest) return false;
        if (cleanDest.startsWith(`${cleanSrc}/`)) return false;
        if (mode === 'move' && parentPath(cleanSrc) === cleanDest) return false;
        return true;
      });
      if (validPaths.length === 0) {
        toast.info('Nothing to transfer', mode === 'move' ? 'Already in that folder' : 'Choose a different folder');
        return;
      }
      try {
        const endpoint = `${filesBase(destAccount)}/${mode}`;
        await api(endpoint, {
          method: 'POST',
          body: { account: destAccount, paths: validPaths, destination: cleanDest },
        });
        touchActivity();
        toast.success(
          mode === 'copy'
            ? `Copied ${validPaths.length} item${validPaths.length > 1 ? 's' : ''}`
            : `Moved ${validPaths.length} item${validPaths.length > 1 ? 's' : ''}`,
          `${destAccount}:${cleanDest}`,
        );
        if (mode === 'move' && sourceAccount === activeAccount) {
          const moved = new Set(validPaths);
          setSelectedPaths((prev) => {
            const next = new Set(prev);
            moved.forEach((p) => next.delete(p));
            return next;
          });
          setSelectedPath((prev) => (prev && moved.has(prev) ? null : prev));
          setPreviewOpen((open) => (open && selectedPath && moved.has(selectedPath) ? false : open));
        }
        refreshListing();
      } catch (err) {
        toast.error(mode === 'copy' ? 'Copy failed' : 'Move failed', getErrorMessage(err));
      }
    },
    [activeAccount, toast, refreshListing, selectedPath, touchActivity],
  );

  const deleteSelectedEntries = useCallback(async () => {
    const targets = selectedEntries.filter((e) => !entryReason(e));
    if (targets.length === 0) return;
    if (targets.length === 1) {
      await deleteEntry(targets[0]);
      return;
    }
    const ok = await confirm({
      title: `Delete ${targets.length} selected items?`,
      description: `This permanently deletes ${targets.length} items in ${currentPath}.`,
      confirmLabel: `Delete ${targets.length}`,
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`${filesBase(activeAccount)}/delete`, {
        method: 'POST',
        body: { account: activeAccount, paths: targets.map((t) => t.path) },
      });
      touchActivity();
      toast.success('Deleted', `${targets.length} items`);
      setSelectedPaths(new Set());
      setSelectedPath(null);
      setPreviewOpen(false);
      refreshListing();
    } catch (err) {
      toast.error('Delete failed', getErrorMessage(err));
    }
  }, [activeAccount, confirm, currentPath, deleteEntry, entryReason, refreshListing, selectedEntries, toast, touchActivity]);

  const draggingPathSet = useMemo(
    () => (draggingInternal && draggingInternal.sourceAccount === activeAccount ? new Set(draggingInternal.paths) : null),
    [activeAccount, draggingInternal],
  );

  const startEntryDrag = useCallback(
    (entry: FileEntry, e: DragEvent) => {
      const liveSel = selectedPathsRef.current;
      const paths = liveSel.has(entry.path) && liveSel.size > 1
        ? Array.from(liveSel)
        : [entry.path];
      const payload: InternalDragPayload = { sourceAccount: activeAccount, paths };
      internalDragRef.current = payload;
      setDraggingInternal(payload);
      setDragCopyMode(copyOnly || e.ctrlKey || e.altKey);
      e.dataTransfer.effectAllowed = 'copyMove';
      e.dataTransfer.setData(INTERNAL_DRAG_MIME, JSON.stringify(payload));
      e.dataTransfer.setData('text/plain', paths.join('\n'));

      // Show a crisp stacked drag ghost reflecting the full group count.
      if (typeof document !== 'undefined' && typeof e.dataTransfer.setDragImage === 'function') {
        const ghost = document.createElement('div');
        ghost.style.position = 'fixed';
        ghost.style.top = '-9999px';
        ghost.style.left = '-9999px';
        ghost.style.pointerEvents = 'none';
        ghost.style.zIndex = '9999';
        ghost.style.display = 'inline-flex';
        ghost.style.alignItems = 'center';
        ghost.style.gap = '8px';
        ghost.style.padding = '7px 10px';
        ghost.style.background = '#111111';
        ghost.style.border = '1px solid #2563eb';
        ghost.style.color = '#ffffff';
        ghost.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, monospace';
        ghost.style.fontSize = '12px';
        ghost.style.lineHeight = '1';
        ghost.style.maxWidth = '280px';
        ghost.style.whiteSpace = 'nowrap';
        if (paths.length > 1) {
          ghost.style.boxShadow = '4px 4px 0 0 #000000, 5px 5px 0 0 #2563eb';
          const badge = document.createElement('span');
          badge.textContent = String(paths.length);
          badge.style.display = 'inline-flex';
          badge.style.alignItems = 'center';
          badge.style.justifyContent = 'center';
          badge.style.minWidth = '20px';
          badge.style.height = '18px';
          badge.style.padding = '0 5px';
          badge.style.background = '#2563eb';
          badge.style.color = '#ffffff';
          badge.style.fontSize = '11px';
          badge.style.fontWeight = '600';
          ghost.appendChild(badge);
          const label = document.createElement('span');
          label.textContent = `${entry.name} + ${paths.length - 1} more`;
          label.style.overflow = 'hidden';
          label.style.textOverflow = 'ellipsis';
          ghost.appendChild(label);
        } else {
          ghost.textContent = entry.name;
        }
        document.body.appendChild(ghost);
        e.dataTransfer.setDragImage(ghost, 14, 16);
        window.requestAnimationFrame(() => ghost.remove());
      }
    },
    [activeAccount, copyOnly],
  );

  const armAccountDwell = useCallback(
    (username: string) => {
      if (username === activeAccount) {
        clearAcctDwell();
        return;
      }
      if (acctHoverKeyRef.current === username) return;
      clearAcctDwell();
      acctHoverKeyRef.current = username;
      setDwellAccount(username);
      acctHoverTimerRef.current = window.setTimeout(() => {
        acctHoverTimerRef.current = null;
        acctHoverKeyRef.current = null;
        setDwellAccount(null);
        setActiveAccount(username);
      }, DRAG_HOVER_MS);
    },
    [activeAccount, clearAcctDwell, setActiveAccount],
  );

  const armTabDwell = useCallback(
    (tabId: string) => {
      if (activeTab?.id === tabId) {
        clearTabDwell();
        return;
      }
      if (tabHoverKeyRef.current === tabId) return;
      clearTabDwell();
      tabHoverKeyRef.current = tabId;
      setDwellTabId(tabId);
      tabHoverTimerRef.current = window.setTimeout(() => {
        tabHoverTimerRef.current = null;
        tabHoverKeyRef.current = null;
        setDwellTabId(null);
        setActiveFolderTab(activeAccount, tabId);
      }, DRAG_HOVER_MS);
    },
    [activeAccount, activeTab?.id, clearTabDwell, setActiveFolderTab],
  );

  const armRootDwell = useCallback(
    (rootPath: string) => {
      if (currentPath === rootPath) {
        clearRootDwell();
        return;
      }
      if (rootHoverKeyRef.current === rootPath) return;
      clearRootDwell();
      rootHoverKeyRef.current = rootPath;
      setDwellRootPath(rootPath);
      rootHoverTimerRef.current = window.setTimeout(() => {
        rootHoverTimerRef.current = null;
        rootHoverKeyRef.current = null;
        setDwellRootPath(null);
        navigate(activeAccount, rootPath);
      }, DRAG_HOVER_MS);
    },
    [activeAccount, clearRootDwell, currentPath, navigate],
  );

  const feedSpringFolder = useCallback(
    (folderPath: string, clientX: number, clientY: number) => {
      const payload = internalDragRef.current;
      if (payload && !canDropInternalIntoDir(payload, activeAccount, folderPath)) {
        clearSpring();
        return;
      }
      if (springKeyRef.current === folderPath && springAnchorRef.current) {
        const dx = clientX - springAnchorRef.current.x;
        const dy = clientY - springAnchorRef.current.y;
        if (dx * dx + dy * dy <= SPRING_SLOP_PX * SPRING_SLOP_PX) return;
      }
      clearSpring();
      springKeyRef.current = folderPath;
      springAnchorRef.current = { x: clientX, y: clientY };
      setSpringFolder(folderPath);
      springTimerRef.current = window.setTimeout(() => {
        springTimerRef.current = null;
        springKeyRef.current = null;
        springAnchorRef.current = null;
        setSpringFolder(null);
        setDropTargetSync(null);
        navigate(activeAccount, folderPath);
      }, SPRING_DELAY_MS);
    },
    [activeAccount, clearSpring, navigate, setDropTargetSync],
  );

  const onPaneDragEnter = (e: DragEvent) => {
    if (!isFileDrag(e)) return;
    const isExt = hasExternalFiles(e);
    const targetDir = dropTargetRef.current ?? currentPath;
    const canDrop = isExt || canDropInternalIntoDir(internalDragRef.current, activeAccount, targetDir);
    if (canDrop) e.preventDefault();
    dragCounterRef.current += 1;
    setDragOverPane(canDrop);
    setDragCopyMode(copyOnly || e.ctrlKey || e.altKey);
  };
  const onPaneDragLeave = (e: DragEvent) => {
    if (!isFileDrag(e)) return;
    dragCounterRef.current -= 1;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setDragOverPane(false);
      setDropTargetSync(null);
      clearSpring();
    }
  };
  const onPaneDragOver = (e: DragEvent) => {
    if (!isFileDrag(e)) return;
    const isExt = hasExternalFiles(e);
    const targetDir = dropTargetRef.current ?? currentPath;
    const canDrop = isExt || canDropInternalIntoDir(internalDragRef.current, activeAccount, targetDir);
    if (!canDrop) {
      setDragOverPane(false);
      e.dataTransfer.dropEffect = 'none';
      return;
    }
    e.preventDefault();
    setDragOverPane(true);
    const copy = Boolean(internalDragRef.current) && (copyOnly || e.ctrlKey || e.altKey);
    setDragCopyMode(copy);
    e.dataTransfer.dropEffect = isExt ? 'copy' : copy ? 'copy' : 'move';
  };
  const onPaneDrop = (e: DragEvent) => {
    if (!isFileDrag(e)) return;
    const targetDir = dropTargetRef.current ?? currentPath;
    const copy = copyOnly || e.ctrlKey || e.altKey;
    const internal = readInternalPayload(e);
    const extFiles = Array.from(e.dataTransfer.files ?? []);
    if (internal && !canDropInternalIntoDir(internal, activeAccount, targetDir)) {
      resetAllDragState();
      return;
    }
    e.preventDefault();
    resetAllDragState();
    if (internal) {
      void transferItems(internal, targetDir, activeAccount, copy ? 'copy' : 'move');
    } else if (extFiles.length > 0) {
      queueUploads(extFiles, targetDir, activeAccount);
    }
  };

  const selectedReason = selectedEntry && entryReason(selectedEntry);

  /* Keyboard shortcuts */
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase() ?? '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;
      if (newFolderOpen || renameTarget || moveTarget) return;

      if (e.key === 'Escape') {
        if (marqueeActiveRef.current) {
          marqueeActiveRef.current = false;
          setMarquee(null);
          return;
        }
        if (selectedPaths.size > 1) {
          setSelectedPaths(new Set());
          setSelectedPath(null);
          return;
        }
        setPreviewOpen(false);
        setContextMenu(null);
        setTabContextMenu(null);
        setPathEditing(false);
        return;
      }
      if (!activeAccount) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        if (entries.length > 0) {
          e.preventDefault();
          setSelectedPaths(new Set(entries.map((x) => x.path)));
          setSelectedPath(entries[0].path);
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'x') {
        if (selectedPathsRef.current.size > 0) {
          e.preventDefault();
          cutEntryToClipboard();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        const textSel = window.getSelection()?.toString() ?? '';
        if (!textSel && selectedPathsRef.current.size > 0) {
          e.preventDefault();
          copyEntryToClipboard();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        if (getActiveClipboard()) {
          e.preventDefault();
          void pasteFromClipboard(currentPath);
        }
        return;
      }

      if (e.key === ' ' || e.code === 'Space') {
        if (selectedEntry) {
          e.preventDefault();
          setPreviewOpen((open) => !open);
        }
        return;
      }
      if (previewOpen && selectedEntry?.is_image) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          stepImage(-1);
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          stepImage(1);
          return;
        }
      }
      if (e.altKey && e.key === 'ArrowUp') {
        e.preventDefault();
        goUp(activeAccount);
        return;
      }
      if (e.key === 'Backspace') {
        e.preventDefault();
        goUp(activeAccount);
        return;
      }
      if (e.key === 'Enter' && selectedEntry) {
        e.preventDefault();
        openEntry(selectedEntry);
        return;
      }
      if (e.key === 'F2' && selectedEntry && !selectedReason) {
        e.preventDefault();
        openRename(selectedEntry);
        return;
      }
      if (e.key === 'Delete' && (selectedPaths.size > 1 || (selectedEntry && !selectedReason))) {
        e.preventDefault();
        void deleteSelectedEntries();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (entries.length === 0) return;
        e.preventDefault();
        const curIdx = selectedEntry ? entries.findIndex((x) => x.path === selectedEntry.path) : -1;
        const nextIdx =
          e.key === 'ArrowDown'
            ? Math.min(entries.length - 1, curIdx + 1)
            : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
        setSelectedPath(entries[nextIdx].path);
        setSelectedPaths(new Set([entries[nextIdx].path]));
        lastAnchorPathRef.current = entries[nextIdx].path;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [
    activeAccount,
    copyEntryToClipboard,
    cutEntryToClipboard,
    currentPath,
    getActiveClipboard,
    pasteFromClipboard,
    selectedReason,
    deleteSelectedEntries,
    selectedPaths,
    entries,
    goUp,
    moveTarget,
    newFolderOpen,
    openEntry,
    openRename,
    previewOpen,
    renameTarget,
    selectedEntry,
    stepImage,
  ]);

  const toggleSort = useCallback(
    (key: FileSortKey) => {
      touchActivity();
      if (sortKey === key) {
        updateView(activeAccount, { sortDir: sortDir === 'asc' ? 'desc' : 'asc' });
      } else {
        updateView(activeAccount, {
          sortKey: key,
          sortDir: key === 'size' || key === 'modified' ? 'desc' : 'asc',
        });
      }
    },
    [activeAccount, sortDir, sortKey, touchActivity, updateView],
  );

  const canGoBack = tab ? tab.historyIndex > 0 : false;
  const canGoForward = tab ? tab.historyIndex < tab.history.length - 1 : false;
  const effectivePath = listError ? currentPath : data?.current_path || currentPath;
  const crumbs = segmentsOf(effectivePath);

  if (!hydrated && openAccounts.length === 0) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-[#000000]" aria-label="Files">
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-white/[0.09] bg-[#000000] px-4">
          <Skeleton className="h-6 w-28" />
          <Skeleton className="h-6 w-24" />
        </div>
        <div className="space-y-2 p-4">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#000000]" aria-label="Files">
      {/* ---------- Account strip (all host accounts permanently open) ---------- */}
      <div className="flex h-10 shrink-0 items-center border-b border-white/[0.09] bg-[#000000] px-3 sm:px-4">
        <div
          ref={accountStrip}
          role="tablist"
          aria-label="File accounts"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden"
        >
          {openAccounts.map((username, idx) => {
            const info = accounts.find((a) => a.username === username);
            const isActiveTab = username === activeAccount;
            const container = byKey.get(username);
            const isContainer = isContainerKey(username);
            const label = isContainer ? container?.name || username.split(':')[2]?.slice(0, 12) || 'Container' : username;
            const running = isActiveTab && data ? data.running : isContainerRunning(container?.state);
            const ws = workspaces[username];
            const wsActivePath =
              ws?.tabs.find((t) => t.id === ws.activeTabId)?.currentPath ??
              ws?.tabs[0]?.currentPath ??
              info?.home ??
              '/';
            const isDwelling = dwellAccount === username;
            const isAcctReorderTarget = acctDropIdx === idx;
            return (
              <div
                key={username}
                draggable
                onDragStart={(e) => {
                  acctDragIdxRef.current = idx;
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData(ACCT_DRAG_MIME, String(idx));
                }}
                onDragEnd={resetAllDragState}
                onDragOver={(e) => {
                  if (acctDragIdxRef.current !== null) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    setAcctDropIdx(idx);
                    return;
                  }
                  if (!isFileDrag(e)) return;
                  const isExt = hasExternalFiles(e);
                  if (!isExt && !canDropInternalIntoDir(internalDragRef.current, username, wsActivePath)) {
                    e.dataTransfer.dropEffect = 'none';
                    return;
                  }
                  e.preventDefault();
                  const copy = Boolean(internalDragRef.current) && (copyOnly || e.ctrlKey || e.altKey);
                  setDragCopyMode(copy);
                  e.dataTransfer.dropEffect = isExt ? 'copy' : copy ? 'copy' : 'move';
                  armAccountDwell(username);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    if (acctHoverKeyRef.current === username) clearAcctDwell();
                    if (acctDropIdx === idx) setAcctDropIdx(null);
                  }
                }}
                onDrop={(e) => {
                  if (acctDragIdxRef.current !== null) {
                    e.preventDefault();
                    const from = acctDragIdxRef.current;
                    resetAllDragState();
                    reorderAccounts(from, idx);
                    return;
                  }
                  if (!isFileDrag(e)) return;
                  const copy = copyOnly || e.ctrlKey || e.altKey;
                  const internal = readInternalPayload(e);
                  const extFiles = Array.from(e.dataTransfer.files ?? []);
                  if (internal && !canDropInternalIntoDir(internal, username, wsActivePath)) {
                    resetAllDragState();
                    return;
                  }
                  e.preventDefault();
                  resetAllDragState();
                  if (internal) {
                    void transferItems(internal, wsActivePath, username, copy ? 'copy' : 'move');
                  } else if (extFiles.length > 0) {
                    queueUploads(extFiles, wsActivePath, username);
                  }
                }}
                className={classNames(
                  'relative inline-flex h-7 shrink-0 items-center border px-3 text-xs font-medium transition-[background-color,border-color,color] duration-150 ease-out',
                  isActiveTab
                    ? 'border-white/[0.16] bg-[#1a1a1a] text-white'
                    : 'border-transparent bg-transparent text-[#8c8c8c] hover:bg-white/[0.04] hover:text-[#e5e5e5]',
                  isDwelling && 'border-[#2563eb] bg-[#2563eb]/15 text-white',
                  isAcctReorderTarget && 'border-l-2 border-l-[#2563eb]',
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActiveTab}
                  aria-label={`${isContainer ? 'Container' : 'Account'} ${label}`}
                  onClick={() => {
                    touchActivity();
                    setActiveAccount(username);
                  }}
                  className="inline-flex min-w-0 items-center gap-2 whitespace-nowrap"
                  title={`${username} · ${wsActivePath}`}
                >
                  {isContainer ? (
                    <Container className={classNames('size-3.5 shrink-0', running ? 'text-emerald-400' : 'text-zinc-400')} />
                  ) : <User className={classNames('size-3.5 shrink-0', isActiveTab ? 'text-[#60a5fa]' : 'text-[#8c8c8c]')} />}
                  <span>{label}</span>
                </button>
                {isContainer && (
                  <button type="button" className="ml-2 p-1 hover:text-white" aria-label={`Close ${label}`} onClick={() => closeAccount(username)}>
                    <X className="size-3" />
                  </button>
                )}
                {isDwelling && (
                  <span
                    className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] origin-left bg-[#2563eb]"
                    style={{ animation: `rf-dwell ${DRAG_HOVER_MS}ms linear forwards` }}
                  />
                )}
              </div>
            );
          })}
        </div>
        <ContainerFilePicker
          containers={containers}
          error={containerError}
          refresh={refreshContainers}
          onSelect={(key) => { touchActivity(); openAccount(key); }}
        />
      </div>

      {/* ---------- Folder tab bar (attached flush to toolbar below; zero jump/resize) ---------- */}
      {activeWorkspace && (
        <div
          role="tablist"
          aria-label={`Tabs for ${activeAccount}`}
          className="flex h-9 shrink-0 items-end gap-1 overflow-x-auto overflow-y-hidden border-b border-white/[0.09] bg-[#000000] px-3 sm:h-10 sm:px-4"
        >
          {activeWorkspace.tabs.map((ft, idx) => {
            const isActiveFt = ft.id === activeTab?.id;
            const isDwelling = dwellTabId === ft.id;
            const isReorderTarget = tabDropIdx === idx;
            const label = tabBaseName(ft.currentPath);
            return (
              <div
                key={ft.id}
                draggable
                onDragStart={(e) => {
                  tabDragIdxRef.current = idx;
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData(TAB_DRAG_MIME, String(idx));
                }}
                onDragEnd={resetAllDragState}
                onDragOver={(e) => {
                  if (tabDragIdxRef.current !== null) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    setTabDropIdx(idx);
                    return;
                  }
                  if (!isFileDrag(e)) return;
                  const isExt = hasExternalFiles(e);
                  if (!isExt && !canDropInternalIntoDir(internalDragRef.current, activeAccount, ft.currentPath)) {
                    e.dataTransfer.dropEffect = 'none';
                    return;
                  }
                  e.preventDefault();
                  const copy = Boolean(internalDragRef.current) && (copyOnly || e.ctrlKey || e.altKey);
                  setDragCopyMode(copy);
                  e.dataTransfer.dropEffect = isExt ? 'copy' : copy ? 'copy' : 'move';
                  armTabDwell(ft.id);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    if (tabHoverKeyRef.current === ft.id) clearTabDwell();
                    if (tabDropIdx === idx) setTabDropIdx(null);
                  }
                }}
                onDrop={(e) => {
                  if (tabDragIdxRef.current !== null) {
                    e.preventDefault();
                    const from = tabDragIdxRef.current;
                    resetAllDragState();
                    reorderFolderTabs(activeAccount, from, idx);
                    return;
                  }
                  if (!isFileDrag(e)) return;
                  const copy = copyOnly || e.ctrlKey || e.altKey;
                  const internal = readInternalPayload(e);
                  const extFiles = Array.from(e.dataTransfer.files ?? []);
                  if (internal && !canDropInternalIntoDir(internal, activeAccount, ft.currentPath)) {
                    resetAllDragState();
                    return;
                  }
                  e.preventDefault();
                  resetAllDragState();
                  if (internal) {
                    void transferItems(internal, ft.currentPath, activeAccount, copy ? 'copy' : 'move');
                  } else if (extFiles.length > 0) {
                    queueUploads(extFiles, ft.currentPath, activeAccount);
                  }
                }}
                onMouseDown={(e) => {
                  if (e.button === 1 && activeWorkspace.tabs.length > 1) {
                    e.preventDefault();
                    closeFolderTab(activeAccount, ft.id);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setTabContextMenu({
                    x: Math.min(e.clientX, window.innerWidth - 200),
                    y: Math.min(e.clientY, window.innerHeight - 160),
                    tabId: ft.id,
                    path: ft.currentPath,
                  });
                }}
                className={classNames(
                  // Uniform height, weight, and box model prevent any resize or reflow on switch
                  'relative -mb-px inline-flex h-[34px] max-w-[200px] min-w-[96px] shrink-0 items-center border px-3 text-xs font-medium transition-[background-color,border-color,color] duration-150 ease-out',
                  isActiveFt
                    ? 'z-10 border-white/[0.12] border-b-[#111111] bg-[#111111] text-white'
                    : 'border-transparent border-b-transparent bg-transparent text-[#8c8c8c] hover:bg-[#0a0a0a] hover:text-[#e5e5e5]',
                  isDwelling && 'z-10 border-[#2563eb] bg-[#2563eb]/15 text-white',
                  isReorderTarget && 'border-l-2 border-l-[#2563eb]',
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActiveFt}
                  aria-label={`Folder tab ${label}`}
                  onClick={() => {
                    touchActivity();
                    setActiveFolderTab(activeAccount, ft.id);
                  }}
                  title={ft.currentPath}
                  className="inline-flex min-w-0 flex-1 items-center gap-2 whitespace-nowrap text-left"
                >
                  <Folder className={classNames('size-3.5 shrink-0', isActiveFt ? 'text-[#60a5fa]' : 'text-[#8c8c8c]')} />
                  <span className="truncate">{label}</span>
                </button>
                {activeWorkspace.tabs.length > 1 && (
                  <button
                    type="button"
                    aria-label={`Close tab ${label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeFolderTab(activeAccount, ft.id);
                    }}
                    className="-mr-1.5 ml-1 inline-flex size-8 shrink-0 items-center justify-center text-[#8c8c8c] transition-colors duration-150 hover:bg-white/[0.08] hover:text-white"
                  >
                    <X className="size-3" />
                  </button>
                )}
                {isDwelling && (
                  <span
                    className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] origin-left bg-[#2563eb]"
                    style={{ animation: `rf-dwell ${DRAG_HOVER_MS}ms linear forwards` }}
                  />
                )}
              </div>
            );
          })}
          <button
            type="button"
            aria-label="New tab"
            title="New tab"
            onClick={() => {
              touchActivity();
              openFolderTab(activeAccount, currentPath, true);
            }}
            className="mb-0.5 inline-flex size-8 shrink-0 items-center justify-center border border-transparent text-[#8c8c8c] transition-colors duration-150 hover:bg-white/[0.06] hover:text-white"
          >
            <Plus className="size-3.5" />
          </button>
        </div>
      )}

      {/* ---------- Toolbar (shares #111111 surface with active folder tab) ---------- */}
      <div className="shrink-0 border-b border-white/[0.09] bg-[#111111] px-3 py-1.5 sm:px-4 sm:py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-0.5">
            <IconButton label="Back" icon={ArrowLeft} disabled={!canGoBack} onClick={() => { touchActivity(); goBack(activeAccount); }} />
            <IconButton label="Forward" icon={ArrowRight} disabled={!canGoForward} onClick={() => { touchActivity(); goForward(activeAccount); }} />
            <IconButton label="Parent folder" icon={ArrowUp} disabled={currentPath === '/'} onClick={() => { touchActivity(); goUp(activeAccount); }} />
            <IconButton label="Refresh" icon={RefreshCw} onClick={() => { refreshListing(); if (containerActive) refreshContainers(); }} />
          </div>

          {pathEditing ? (
            <input
              ref={pathInputRef}
              className="input mono h-8 min-w-[180px] flex-1 text-xs"
              aria-label="Edit path"
              value={pathDraft}
              onChange={(e) => setPathDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitPathEdit();
                if (e.key === 'Escape') setPathEditing(false);
              }}
              onBlur={() => setPathEditing(false)}
            />
          ) : (
            <div
              ref={breadcrumbRef}
              className="flex h-8 min-w-0 flex-1 cursor-text items-center gap-0.5 overflow-x-auto overflow-y-hidden border border-white/[0.12] bg-[#000000] px-2 font-mono text-xs sm:min-w-[180px]"
              aria-label="Current path"
              onClick={beginPathEdit}
            >
              {crumbs.map((seg, i) => (
                <span key={seg.path} className="inline-flex shrink-0 items-center">
                  {i > 0 && <ChevronRight className="size-3 text-[#525252]" />}
                  <button
                    type="button"
                    aria-label={`Go to ${seg.path}`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      touchActivity();
                      navigate(activeAccount, seg.path);
                    }}
                    className={classNames(
                      'inline-flex min-h-8 items-center px-1 py-0.5 transition-colors duration-150 hover:text-[#60a5fa]',
                      i === crumbs.length - 1 ? 'font-medium text-white' : 'text-[#8c8c8c]',
                    )}
                  >
                    {seg.label}
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="relative min-w-0 flex-1 max-sm:order-1 max-sm:basis-[calc(100%-112px)] sm:w-36 sm:flex-none">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#8c8c8c]" />
            <input
              className="input h-8 pl-8 text-xs"
              aria-label="Filter files"
              placeholder="Filter"
              value={filterInput}
              onChange={(e) => setFilterInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setFilterInput('');
              }}
            />
          </div>

          <div className="flex items-center gap-0.5 max-sm:order-3" role="group" aria-label="View mode">
            <IconButton
              label="List view"
              icon={List}
              tone={viewMode === 'list' ? 'default' : 'ghost'}
              aria-pressed={viewMode === 'list'}
              onClick={() => updateView(activeAccount, { viewMode: 'list' })}
              className={viewMode === 'list' ? 'border-[#2563eb]/60 bg-[#2563eb]/15 text-[#60a5fa]' : undefined}
            />
            <IconButton
              label="Grid view"
              icon={LayoutGrid}
              tone={viewMode === 'grid' ? 'default' : 'ghost'}
              aria-pressed={viewMode === 'grid'}
              onClick={() => updateView(activeAccount, { viewMode: 'grid' })}
              className={viewMode === 'grid' ? 'border-[#2563eb]/60 bg-[#2563eb]/15 text-[#60a5fa]' : undefined}
            />
            <IconButton
              label={showHidden ? 'Hide hidden files' : 'Show hidden files'}
              icon={showHidden ? Eye : EyeOff}
              aria-pressed={showHidden}
              tone={showHidden ? 'default' : 'ghost'}
              onClick={() => {
                touchActivity();
                updateView(activeAccount, { showHidden: !showHidden });
              }}
              className={showHidden ? 'border-[#2563eb]/60 bg-[#2563eb]/15 text-[#60a5fa]' : undefined}
            />
          </div>

          <div className="flex items-center gap-1 max-sm:order-3">
            <div className="w-24 sm:w-[104px]">
              <select
                className="input h-8 text-xs"
                aria-label="Sort by"
                value={sortKey}
                onChange={(e) => {
                  touchActivity();
                  updateView(activeAccount, { sortKey: e.target.value as FileSortKey });
                }}
              >
                <option value="name">Name</option>
                <option value="modified">Modified</option>
                <option value="size">Size</option>
                <option value="type">Type</option>
              </select>
            </div>
            <IconButton
              label="Toggle sort direction"
              icon={sortDir === 'asc' ? ArrowUp : ArrowDown}
              onClick={() => {
                touchActivity();
                updateView(activeAccount, { sortDir: sortDir === 'asc' ? 'desc' : 'asc' });
              }}
            />
          </div>

          <div
            className="inline-flex h-8 items-center border border-white/[0.12] bg-[#000000] max-sm:order-2"
            role="group"
            aria-label="File size"
          >
            <button
              type="button"
              onClick={() => changeUiScale(UI_SCALE_ORDER[Math.max(0, scaleIdx - 1)])}
              disabled={scaleIdx <= 0}
              aria-label="Smaller files"
              title="Smaller items"
              className="inline-flex size-8 items-center justify-center text-[#b3b3b3] transition-colors duration-150 hover:bg-white/[0.06] hover:text-white disabled:opacity-35 sm:size-7"
            >
              <Minus className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => changeUiScale(UI_SCALE_ORDER[(scaleIdx + 1) % UI_SCALE_ORDER.length])}
              aria-label="Cycle file size"
              title="Item size (S / M / L)"
              className="mono min-w-[28px] border-x border-white/[0.09] px-1 text-[11px] font-medium text-[#b3b3b3] transition-colors duration-150 hover:text-white"
            >
              {UI_SCALE_LABEL[uiScale]}
            </button>
            <button
              type="button"
              onClick={() => changeUiScale(UI_SCALE_ORDER[Math.min(UI_SCALE_ORDER.length - 1, scaleIdx + 1)])}
              disabled={scaleIdx >= UI_SCALE_ORDER.length - 1}
              aria-label="Bigger files"
              title="Bigger items"
              className="inline-flex size-8 items-center justify-center text-[#b3b3b3] transition-colors duration-150 hover:bg-white/[0.06] hover:text-white disabled:opacity-35 sm:size-7"
            >
              <Plus className="size-3.5" />
            </button>
          </div>

          {containerActive && (
            <>
              <input
                hidden
                type="file"
                multiple
                ref={uploadInput}
                onChange={(e) => {
                  queueUploads(Array.from(e.target.files ?? []), currentPath, activeAccount);
                  e.target.value = '';
                }}
              />
              <Button size="sm" icon={Upload} disabled={!writable} title={!writable ? changeReason : undefined}
                aria-label="Upload files" onClick={() => uploadInput.current?.click()}>
                <span className="max-sm:hidden">Upload</span>
              </Button>
            </>
          )}
          {clipboard && (
            <Button
              size="sm"
              variant="secondary"
              disabled={Boolean(pasteDisabledReason)}
              title={pasteDisabledReason || `Paste ${clipboard.paths.length} item${clipboard.paths.length > 1 ? 's' : ''}`}
              icon={ClipboardPaste}
              aria-label="Paste"
              className="max-sm:order-3 max-sm:px-2.5"
              onClick={() => void pasteFromClipboard(currentPath)}
            >
              <span className="max-sm:hidden">
                Paste{clipboard.paths.length > 1 ? ` (${clipboard.paths.length})` : ''}
              </span>
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            disabled={!writable}
            title={!writable ? changeReason : undefined}
            icon={FolderPlus}
            aria-label="New folder"
            className="max-sm:order-3 max-sm:px-2.5"
            onClick={() => {
              setNewFolderName('');
              setNewFolderOpen(true);
            }}
          >
            <span className="max-sm:hidden">New folder</span>
          </Button>
        </div>

        {/* Quick locations (hover 500ms while dragging to open, or drop directly) */}
        {data && data.roots.length > 0 && (
          <div className="mt-1.5 flex flex-nowrap items-center gap-1.5 overflow-x-auto overflow-y-hidden sm:mt-2" aria-label="Quick locations">
            {containerActive && (
              <span className="shrink-0 text-xs text-zinc-400">
                {byKey.get(activeAccount)?.runtime_id || activeAccount.split(':')[1]} · {data.running ? 'Running' : 'Stopped'}
                {!data.can_modify && <span title={changeReason}> · Rename, move and delete unavailable</span>}
                {mount && <span className="text-amber-300"> · {mount.kind === 'bind' ? 'Host bind mount' : mount.kind} {mount.path}</span>}
                {!writable && ' · Read-only'}
              </span>
            )}
            <HardDrive className="size-3.5 shrink-0 text-[#8c8c8c]" />
            {data.roots.map((root) => {
              const isCurrent = effectivePath === root.path;
              const isDwelling = dwellRootPath === root.path;
              return (
                <button
                  key={`${root.label}:${root.path}`}
                  type="button"
                  onClick={() => {
                    touchActivity();
                    navigate(activeAccount, root.path);
                  }}
                  onDragEnter={(e) => {
                    if (!isFileDrag(e)) return;
                    const isExt = hasExternalFiles(e);
                    if (!isExt && !canDropInternalIntoDir(internalDragRef.current, activeAccount, root.path)) return;
                    e.preventDefault();
                    armRootDwell(root.path);
                  }}
                  onDragOver={(e) => {
                    if (!isFileDrag(e)) return;
                    const isExt = hasExternalFiles(e);
                    if (!isExt && !canDropInternalIntoDir(internalDragRef.current, activeAccount, root.path)) {
                      e.dataTransfer.dropEffect = 'none';
                      return;
                    }
                    e.preventDefault();
                    const copy = Boolean(internalDragRef.current) && (copyOnly || e.ctrlKey || e.altKey);
                    setDragCopyMode(copy);
                    e.dataTransfer.dropEffect = isExt ? 'copy' : copy ? 'copy' : 'move';
                    armRootDwell(root.path);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      if (rootHoverKeyRef.current === root.path) clearRootDwell();
                    }
                  }}
                  onDrop={(e) => {
                    if (!isFileDrag(e)) return;
                    const copy = copyOnly || e.ctrlKey || e.altKey;
                    const internal = readInternalPayload(e);
                    const extFiles = Array.from(e.dataTransfer.files ?? []);
                    if (internal && !canDropInternalIntoDir(internal, activeAccount, root.path)) {
                      resetAllDragState();
                      return;
                    }
                    e.preventDefault();
                    e.stopPropagation();
                    resetAllDragState();
                    if (internal) {
                      void transferItems(internal, root.path, activeAccount, copy ? 'copy' : 'move');
                    } else if (extFiles.length > 0) {
                      queueUploads(extFiles, root.path, activeAccount);
                    }
                  }}
                  aria-label={`Go to ${root.label}`}
                  className={classNames(
                    'relative shrink-0 overflow-hidden border px-2 py-0.5 font-mono text-[11px] transition-[background-color,border-color,color] duration-150 ease-out max-sm:inline-flex max-sm:h-8 max-sm:min-h-8 max-sm:items-center',
                    isCurrent
                      ? 'border-[#2563eb]/60 bg-[#2563eb]/15 text-[#93c5fd]'
                      : 'border-white/[0.1] bg-[#000000] text-[#b3b3b3] hover:border-white/[0.22] hover:text-white',
                    isDwelling && 'border-[#2563eb] bg-[#2563eb]/20 text-white',
                  )}
                >
                  {root.label}
                  {isDwelling && (
                    <span
                      className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] origin-left bg-[#2563eb]"
                      style={{ animation: `rf-dwell ${DRAG_HOVER_MS}ms linear forwards` }}
                    />
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* ---------- Main pane + preview ---------- */}
      <div className="flex min-h-0 flex-1">
        <div
          className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-[#0a0a0a]"
          onDragEnter={onPaneDragEnter}
          onDragLeave={onPaneDragLeave}
          onDragOver={onPaneDragOver}
          onDrop={onPaneDrop}
        >
          {listError && (
            <div className="p-4">
              <Notice
                tone="rose"
                action={
                  <Button size="sm" variant="secondary" icon={RefreshCw} onClick={refreshListing}>
                    Retry
                  </Button>
                }
              >
                {listError}
              </Notice>
            </div>
          )}

          <div
            ref={scrollPaneRef}
            onMouseDown={handlePanePointerDown}
            onPointerDown={handlePanePointerDownTouch}
            onPointerMove={handlePanePointerMove}
            onPointerUp={endTouchSelection}
            onPointerCancel={endTouchSelection}
            onContextMenu={(ev) => {
              if (!clipboard) return;
              const target = ev.target as HTMLElement | null;
              if (target?.closest('[data-file-path], button, input, select, a, thead')) return;
              ev.preventDefault();
              setContextMenu(null);
              setPaneContextMenu({
                x: Math.max(8, Math.min(ev.clientX, window.innerWidth - 220)),
                y: Math.max(8, Math.min(ev.clientY, window.innerHeight - 120)),
              });
            }}
            className={classNames(
              'scroll-pane relative min-h-0 flex-1 overflow-auto pb-16 transition-opacity duration-150 ease-out',
              marquee && 'select-none',
              loading && data ? 'opacity-60' : 'opacity-100',
            )}
          >
            {marquee && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute z-30 border border-[#2563eb]/90 bg-[#2563eb]/20"
                style={{
                  left: marquee.left,
                  top: marquee.top,
                  width: marquee.width,
                  height: marquee.height,
                }}
              />
            )}
            {loading && !data ? (
              <div className="space-y-2 p-4">
                {containerActive && (
                  <div className="flex items-center gap-3 text-sm text-zinc-400">
                    Reading container files…
                    <Button size="xs" onClick={() => {
                      loadingRef.current?.abort();
                      setListError('Loading cancelled');
                    }}>Cancel</Button>
                  </div>
                )}
                {Array.from({ length: 6 }).map((_, i) => (
                  <Skeleton key={i} className="h-10 w-full" />
                ))}
              </div>
            ) : entries.length === 0 && !listError ? (
              <div className="p-6">
                <EmptyState
                  icon={FolderOpen}
                  title={debouncedFilter ? 'No files match the filter' : 'Empty folder'}
                  action={
                    <Button size="sm" variant="secondary" icon={FolderPlus} disabled={!writable} onClick={() => setNewFolderOpen(true)}>
                      New folder
                    </Button>
                  }
                />
              </div>
            ) : viewMode === 'list' ? (
              <table className="w-full border-collapse text-left text-xs max-sm:table-fixed">
                <thead className="sticky top-0 z-10 bg-[#0a0a0a]">
                  <tr className="border-b border-white/[0.09]">
                    <th className="px-3 py-2 font-medium text-[#8c8c8c] sm:px-4">
                      <SortButton label="Name" active={sortKey === 'name'} dir={sortDir} onClick={() => toggleSort('name')} />
                    </th>
                    <th className="w-[76px] px-2 py-2 text-right font-medium text-[#8c8c8c] sm:w-[144px] sm:px-3">
                      <SortButton label="Size" active={sortKey === 'size'} dir={sortDir} onClick={() => toggleSort('size')} align="right" />
                    </th>
                    <th className="hidden w-[196px] whitespace-nowrap px-3 py-2 font-medium text-[#8c8c8c] md:table-cell">
                      <SortButton label="Modified" active={sortKey === 'modified'} dir={sortDir} onClick={() => toggleSort('modified')} />
                    </th>
                    <th className="hidden w-[108px] px-3 py-2 font-medium text-[#8c8c8c] lg:table-cell">
                      <SortButton label="Perms" active={sortKey === 'type'} dir={sortDir} onClick={() => toggleSort('type')} />
                    </th>
                    <th className="hidden w-[104px] px-3 py-2 font-medium text-[#8c8c8c] xl:table-cell">
                      Owner
                    </th>
                    <th className="w-[116px] px-2 py-2 text-right font-medium text-[#8c8c8c] sm:w-[108px] sm:px-4">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((entry) => (
                    <ListRow
                      key={entry.path}
                      entry={entry}
                      account={activeAccount}
                      uiScale={uiScale}
                      selected={selectedPaths.has(entry.path)}
                      dragging={Boolean(draggingPathSet?.has(entry.path))}
                      dropTarget={dropTarget === entry.path}
                      springActive={springFolder === entry.path}
                      onSelect={(ev) => handleEntryTap(entry, ev)}
                      onOpen={() => openEntry(entry)}
                      onDragStartEntry={(ev) => startEntryDrag(entry, ev)}
                      onDragEndEntry={resetAllDragState}
                      onContextMenu={(ev) => {
                        ev.preventDefault();
                        if (!selectedPaths.has(entry.path)) {
                          setSelectedPath(entry.path);
                          setSelectedPaths(new Set([entry.path]));
                          lastAnchorPathRef.current = entry.path;
                        }
                        setContextMenu({
                          x: Math.max(8, Math.min(ev.clientX, window.innerWidth - 240)),
                          y: Math.max(8, Math.min(ev.clientY, window.innerHeight - 280)),
                          entry,
                        });
                      }}
                      onDownload={() => downloadEntry(entry)}
                      changeReason={entryReason(entry)}
                      onRename={() => openRename(entry)}
                      onDelete={() => void deleteEntry(entry)}
                      onDragEnterFolder={() => {
                        if (entry.kind === 'dir' && (!internalDragRef.current || canDropInternalIntoDir(internalDragRef.current, activeAccount, entry.path))) {
                          setDropTargetSync(entry.path);
                        }
                      }}
                      onDragOverFolder={(ev) => {
                        if (entry.kind === 'dir') {
                          if (internalDragRef.current && !canDropInternalIntoDir(internalDragRef.current, activeAccount, entry.path)) {
                            ev.dataTransfer.dropEffect = 'none';
                            if (dropTargetRef.current === entry.path) setDropTargetSync(null);
                            return;
                          }
                          setDropTargetSync(entry.path);
                          feedSpringFolder(entry.path, ev.clientX, ev.clientY);
                        }
                      }}
                      onDragLeaveFolder={() => {
                        if (dropTargetRef.current === entry.path) setDropTargetSync(null);
                        if (springKeyRef.current === entry.path) clearSpring();
                      }}
                    />
                  ))}
                </tbody>
              </table>
            ) : (
              <div className={classNames('grid gap-3 p-4', scaleStyle.gridCols)}>
                {entries.map((entry) => (
                  <GridTile
                    key={entry.path}
                    entry={entry}
                    account={activeAccount}
                    uiScale={uiScale}
                    selected={selectedPaths.has(entry.path)}
                    dragging={Boolean(draggingPathSet?.has(entry.path))}
                    dropTarget={dropTarget === entry.path}
                    springActive={springFolder === entry.path}
                    onSelect={(ev) => handleEntryTap(entry, ev)}
                    onOpen={() => openEntry(entry)}
                    onDragStartEntry={(ev) => startEntryDrag(entry, ev)}
                    onDragEndEntry={resetAllDragState}
                    onContextMenu={(ev) => {
                      ev.preventDefault();
                      if (!selectedPaths.has(entry.path)) {
                        setSelectedPath(entry.path);
                        setSelectedPaths(new Set([entry.path]));
                        lastAnchorPathRef.current = entry.path;
                      }
                      setContextMenu({
                        x: Math.max(8, Math.min(ev.clientX, window.innerWidth - 240)),
                        y: Math.max(8, Math.min(ev.clientY, window.innerHeight - 280)),
                        entry,
                      });
                    }}
                    onDragEnterFolder={() => {
                      if (entry.kind === 'dir' && (!internalDragRef.current || canDropInternalIntoDir(internalDragRef.current, activeAccount, entry.path))) {
                        setDropTargetSync(entry.path);
                      }
                    }}
                    onDragOverFolder={(ev) => {
                      if (entry.kind === 'dir') {
                        if (internalDragRef.current && !canDropInternalIntoDir(internalDragRef.current, activeAccount, entry.path)) {
                          ev.dataTransfer.dropEffect = 'none';
                          if (dropTargetRef.current === entry.path) setDropTargetSync(null);
                          return;
                        }
                        setDropTargetSync(entry.path);
                        feedSpringFolder(entry.path, ev.clientX, ev.clientY);
                      }
                    }}
                    onDragLeaveFolder={() => {
                      if (dropTargetRef.current === entry.path) setDropTargetSync(null);
                      if (springKeyRef.current === entry.path) clearSpring();
                    }}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Quiet status line */}
          <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-white/[0.09] bg-[#0a0a0a] px-4 py-1.5 font-mono text-[11px] text-[#8c8c8c]">
            <span className="tnum">
              {data && data.filtered_count !== data.total_count
                ? `${data.filtered_count} / ${data.total_count} items`
                : `${data ? data.total_count : entries.length} items`}
            </span>
            <span className="tnum text-[#b3b3b3]">
              {selectedPaths.size > 1
                ? `${selectedPaths.size} selected · ${formatBytes(selectedTotalBytes)}`
                : formatBytes(totalSizeBytes)}
            </span>
            {selectedPaths.size <= 1 && selectedEntry && (
              <span className="hidden min-w-0 truncate text-[#8c8c8c] sm:block">{selectedEntry.path}</span>
            )}
            <span className="flex-1" />
            {selectedPaths.size === 0 && (
              <span className="text-[#6b6b6b] lg:hidden">
                Double-tap opens · long-press &amp; drag selects
              </span>
            )}
            {selectedPaths.size >= 1 && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!writable}
                  onClick={() => cutEntryToClipboard()}
                  className="text-[#b3b3b3] hover:text-white disabled:opacity-40"
                >
                  Cut
                </button>
                <button
                  type="button"
                  onClick={() => copyEntryToClipboard()}
                  className="text-[#b3b3b3] hover:text-white"
                >
                  Copy
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const txt = selectedEntries.map((x) => x.path).join('\n');
                    void copyText(txt).then((ok) => {
                      if (ok) toast.success(`Copied ${selectedEntries.length} paths`);
                    });
                  }}
                  className="text-[#b3b3b3] hover:text-white"
                >
                  Copy paths
                </button>
                <button
                  type="button"
                  disabled={!writable}
                  onClick={() => void deleteSelectedEntries()}
                  className="text-[#e57376] hover:text-[#f59ea0] disabled:opacity-40"
                >
                  Delete ({selectedPaths.size})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedPaths(new Set());
                    setSelectedPath(null);
                  }}
                  className="text-[#8c8c8c] hover:text-white"
                >
                  Clear
                </button>
              </div>
            )}
            {draggingInternal && (
              <span className="text-[#60a5fa]">
                {dragCopyMode ? 'Copy' : 'Move'} {draggingInternal.paths.length} item
                {draggingInternal.paths.length > 1 ? 's' : ''}
              </span>
            )}
          </div>

          {/* Drop overlay (only shown for external uploads or internal drags from a different folder) */}
          {dragOverPane && !dropTarget && (!draggingInternal || canDropInternalIntoDir(draggingInternal, activeAccount, currentPath)) && (
            <div className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center border border-dashed border-[#2563eb] bg-[#2563eb]/10">
              <div className="flex items-center gap-2 bg-[#000000]/90 px-4 py-2 text-xs font-medium text-white">
                {draggingInternal ? (
                  <>
                    <Move className="size-4 text-[#60a5fa]" />
                    {dragCopyMode ? 'Copy' : 'Move'} {draggingInternal.paths.length > 1 ? `${draggingInternal.paths.length} items ` : ''}to <span className="mono text-[#93c5fd]">{activeAccount}:{currentPath}</span>
                  </>
                ) : (
                  <>
                    <Upload className="size-4 text-[#60a5fa]" />
                    Drop to upload to <span className="mono text-[#93c5fd]">{currentPath}</span>
                  </>
                )}
              </div>
            </div>
          )}
          {dragOverPane && dropTarget && (
            <div className="pointer-events-none absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-2 border border-dashed border-[#2563eb] bg-[#000000]/90 px-3 py-1.5 text-xs font-medium text-white">
              {draggingInternal ? (
                <>
                  <Move className="size-4 text-[#60a5fa]" />
                  {dragCopyMode ? 'Copy' : 'Move'} {draggingInternal.paths.length > 1 ? `${draggingInternal.paths.length} items ` : ''}to <span className="mono text-[#93c5fd]">{dropTarget}</span>
                </>
              ) : (
                <>
                  <Upload className="size-4 text-[#60a5fa]" />
                  Upload to <span className="mono text-[#93c5fd]">{dropTarget}</span>
                </>
              )}
            </div>
          )}
        </div>

        {/* Preview panel */}
        {previewOpen && selectedEntry && (
          <>
            <div className="fixed inset-0 z-30 bg-black/60 lg:hidden" onClick={() => setPreviewOpen(false)} aria-hidden />
            <PreviewPanel
              entry={selectedEntry}
              account={activeAccount}
              previewData={previewData}
              previewLoading={previewLoading}
              previewError={previewError}
              imageDims={imageDims}
              onImageLoad={(w, h) => setImageDims({ w, h })}
              hasPrev={imageEntries.length > 1}
              hasNext={imageEntries.length > 1}
              onPrev={() => stepImage(-1)}
              onNext={() => stepImage(1)}
              onClose={() => setPreviewOpen(false)}
              onOpen={() => openEntry(selectedEntry)}
              onDownload={() => downloadEntry(selectedEntry)}
              changeReason={entryReason(selectedEntry)}
              onRename={() => openRename(selectedEntry)}
              onDelete={() => void deleteEntry(selectedEntry)}
            />
          </>
        )}
      </div>

      {/* ---------- Entry context menu ---------- */}
      {contextMenu && (
        <div
          role="menu"
          aria-label={`Actions for ${contextMenu.entry.name}`}
          className="fixed z-50 w-[220px] border border-white/[0.12] bg-[#111111] py-1"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <MenuItem
            icon={contextMenu.entry.kind === 'dir' ? FolderOpen : Eye}
            label="Open"
            onClick={() => {
              setContextMenu(null);
              openEntry(contextMenu.entry);
            }}
          />
          {contextMenu.entry.kind === 'dir' && (
            <MenuItem
              icon={Plus}
              label="Open in new tab"
              onClick={() => {
                const p = contextMenu.entry.path;
                setContextMenu(null);
                touchActivity();
                openFolderTab(activeAccount, p, true);
              }}
            />
          )}
          <MenuItem
            icon={Eye}
            label="Preview"
            onClick={() => {
              setContextMenu(null);
              selectEntry(contextMenu.entry, true);
            }}
          />
          {(containerActive ? contextMenu.entry.kind === 'file' : contextMenu.entry.kind !== 'dir') && (
            <MenuItem icon={Download} label="Download" onClick={() => downloadEntry(contextMenu.entry)} />
          )}
          <div className="my-1 border-t border-white/[0.08]" />
          <MenuItem disabledReason={entryReason(contextMenu.entry)} icon={Pencil} label="Rename" onClick={() => openRename(contextMenu.entry)} />
          <MenuItem disabledReason={entryReason(contextMenu.entry)} icon={Move} label="Move to…" onClick={() => openMove(contextMenu.entry, 'move')} />
          <MenuItem
            disabledReason={entryReason(contextMenu.entry) || (containerActive && !['dir', 'file'].includes(contextMenu.entry.kind) ? 'Cannot cut links or special files' : undefined)}
            icon={Scissors}
            label={selectedPaths.has(contextMenu.entry.path) && selectedPaths.size > 1 ? `Cut (${selectedPaths.size})` : 'Cut'}
            onClick={() => cutEntryToClipboard(contextMenu.entry)}
          />
          <MenuItem
            disabledReason={containerActive && !['dir', 'file'].includes(contextMenu.entry.kind) ? 'Cannot copy links or special files' : undefined}
            icon={Copy}
            label={selectedPaths.has(contextMenu.entry.path) && selectedPaths.size > 1 ? `Copy (${selectedPaths.size})` : 'Copy'}
            onClick={() => copyEntryToClipboard(contextMenu.entry)}
          />
          {clipboard && (
            <MenuItem
              disabledReason={pasteDisabledReason}
              icon={ClipboardPaste}
              label={
                contextMenu.entry.kind === 'dir'
                  ? `Paste into ${contextMenu.entry.name}${clipboard.paths.length > 1 ? ` (${clipboard.paths.length})` : ''}`
                  : `Paste${clipboard.paths.length > 1 ? ` (${clipboard.paths.length})` : ''}`
              }
              onClick={() => void pasteFromClipboard(contextMenu.entry.kind === 'dir' ? contextMenu.entry.path : currentPath)}
            />
          )}
          <MenuItem icon={Copy} label="Copy path" onClick={() => copyEntryPath(contextMenu.entry)} />
          <div className="my-1 border-t border-white/[0.08]" />
          <MenuItem disabledReason={entryReason(contextMenu.entry)} icon={Trash2} label="Delete" danger onClick={() => void deleteEntry(contextMenu.entry)} />
        </div>
      )}

      {/* ---------- Empty pane context menu ---------- */}
      {paneContextMenu && clipboard && (
        <div
          role="menu"
          aria-label="Folder actions"
          className="fixed z-50 w-[200px] border border-white/[0.12] bg-[#111111] py-1"
          style={{ left: paneContextMenu.x, top: paneContextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <MenuItem
            disabledReason={pasteDisabledReason}
            icon={ClipboardPaste}
            label={`Paste${clipboard.paths.length > 1 ? ` (${clipboard.paths.length})` : ''}`}
            onClick={() => void pasteFromClipboard(currentPath)}
          />
        </div>
      )}

      {/* ---------- Folder tab context menu ---------- */}
      {tabContextMenu && (
        <div
          role="menu"
          aria-label="Tab actions"
          className="fixed z-50 w-[200px] border border-white/[0.12] bg-[#111111] py-1"
          style={{ left: tabContextMenu.x, top: tabContextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <MenuItem
            icon={Plus}
            label="New tab"
            onClick={() => {
              const p = tabContextMenu.path;
              setTabContextMenu(null);
              touchActivity();
              openFolderTab(activeAccount, p, true);
            }}
          />
          <MenuItem
            icon={Copy}
            label="Duplicate tab"
            onClick={() => {
              const id = tabContextMenu.tabId;
              setTabContextMenu(null);
              touchActivity();
              duplicateFolderTab(activeAccount, id);
            }}
          />
          {activeWorkspace && activeWorkspace.tabs.length > 1 && (
            <>
              <MenuItem
                icon={X}
                label="Close other tabs"
                onClick={() => {
                  const id = tabContextMenu.tabId;
                  setTabContextMenu(null);
                  closeOtherFolderTabs(activeAccount, id);
                }}
              />
              <MenuItem
                icon={Trash2}
                label="Close tab"
                danger
                onClick={() => {
                  const id = tabContextMenu.tabId;
                  setTabContextMenu(null);
                  closeFolderTab(activeAccount, id);
                }}
              />
            </>
          )}
        </div>
      )}

      {/* ---------- Modals ---------- */}
      <Modal
        open={newFolderOpen}
        onClose={() => setNewFolderOpen(false)}
        title="New folder"
        footer={
          <>
            <Button variant="secondary" onClick={() => setNewFolderOpen(false)}>Cancel</Button>
            <Button variant="primary" loading={creatingFolder} onClick={() => void submitMkdir()}>Create</Button>
          </>
        }
      >
        <input
          autoFocus
          className="input mono"
          aria-label="New folder name"
          placeholder="Folder name"
          value={newFolderName}
          onChange={(e) => setNewFolderName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submitMkdir();
          }}
        />
      </Modal>

      <Modal
        open={Boolean(renameTarget)}
        onClose={() => setRenameTarget(null)}
        title="Rename"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRenameTarget(null)}>Cancel</Button>
            <Button variant="primary" loading={renaming} onClick={() => void submitRename()}>Save</Button>
          </>
        }
      >
        <input
          autoFocus
          className="input mono"
          aria-label="New name"
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submitRename();
          }}
        />
      </Modal>

      <Modal
        open={Boolean(moveTarget)}
        onClose={() => setMoveTarget(null)}
        title={opMode === 'copy' ? 'Copy to' : 'Move to'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setMoveTarget(null)}>Cancel</Button>
            <Button variant="primary" loading={moving} onClick={() => void submitMove()}>
              {opMode === 'copy' ? 'Copy' : 'Move'}
            </Button>
          </>
        }
      >
        <input
          autoFocus
          className="input mono"
          aria-label="Destination path"
          value={moveDest}
          onChange={(e) => setMoveDest(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submitMove();
          }}
        />
      </Modal>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Subcomponents                                                       */
/* ------------------------------------------------------------------ */

function SortButton({
  label,
  active,
  dir,
  onClick,
  align = 'left',
}: {
  label: string;
  active: boolean;
  dir: 'asc' | 'desc';
  onClick: () => void;
  align?: 'left' | 'right';
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Sort by ${label}`}
      className={classNames(
        'inline-flex items-center gap-1 text-xs transition-colors hover:text-white max-sm:min-h-8',
        align === 'right' && 'ml-auto',
        active ? 'text-white' : 'text-[#8c8c8c]',
      )}
    >
      {label}
      {active && (dir === 'asc' ? <ArrowUp className="size-3 text-[#60a5fa]" /> : <ArrowDown className="size-3 text-[#60a5fa]" />)}
    </button>
  );
}

function MenuItem({
  icon: Icon,
  label,
  danger,
  disabledReason,
  onClick,
}: {
  icon: typeof Eye;
  label: string;
  danger?: boolean;
  disabledReason?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      title={disabledReason}
      disabled={!!disabledReason}
      onClick={onClick}
      className={classNames(
        'flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-xs transition-colors duration-120 disabled:opacity-40',
        danger ? 'text-[#f59ea0] hover:bg-[#e5484d]/15' : 'text-[#e5e5e5] hover:bg-white/[0.06]',
      )}
    >
      <Icon className="size-4 shrink-0 text-[#8c8c8c]" />
      {label}
    </button>
  );
}

function EntryIcon({ entry, className }: { entry: FileEntry; className?: string }) {
  if (entry.kind === 'dir') return <Folder className={className} />;
  if (entry.is_image) return <FileImage className={className} />;
  if (entry.is_text) return <FileText className={className} />;
  return <File className={className} />;
}

interface EntryHandlers {
  onSelect: (e: React.MouseEvent) => void;
  onOpen: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onDragStartEntry: (e: DragEvent) => void;
  onDragEndEntry: () => void;
  onDragEnterFolder: () => void;
  onDragOverFolder: (e: DragEvent) => void;
  onDragLeaveFolder: () => void;
}

function ListRow({
  entry,
  account,
  uiScale,
  selected,
  dragging,
  dropTarget,
  springActive,
  onSelect,
  onOpen,
  onContextMenu,
  onDownload,
  changeReason,
  onRename,
  onDelete,
  onDragStartEntry,
  onDragEndEntry,
  onDragEnterFolder,
  onDragOverFolder,
  onDragLeaveFolder,
}: EntryHandlers & {
  entry: FileEntry;
  account: string;
  uiScale: FileUiScale;
  selected: boolean;
  dragging: boolean;
  dropTarget: boolean;
  springActive: boolean;
  onDownload: () => void;
  changeReason?: string;
  onRename: () => void;
  onDelete: () => void;
}) {
  const sc = UI_SCALE_STYLES[uiScale];
  return (
    <tr
      data-file-path={entry.path}
      aria-selected={selected}
      onClick={onSelect}
      onDoubleClick={onOpen}
      onContextMenu={onContextMenu}
      onDragEnter={(e) => {
        if (entry.kind === 'dir') {
          e.preventDefault();
          onDragEnterFolder();
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          onDragLeaveFolder();
        }
      }}
      onDragOver={(e) => {
        if (entry.kind === 'dir') {
          e.preventDefault();
          onDragOverFolder(e);
        }
      }}
      className={classNames(
        'group relative cursor-default border-b border-white/[0.06] transition-colors duration-120',
        sc.rowHeight,
        sc.rowText,
        entry.is_hidden && 'opacity-75',
        dragging && 'opacity-45',
        selected ? 'bg-[#1a1a1a]' : 'hover:bg-[#161616]',
        dropTarget && 'bg-[#2563eb]/15 outline outline-1 outline-[#2563eb]',
        springActive && 'shadow-[inset_0_-2px_0_#2563eb]',
      )}
    >
      <td className="px-3 py-1.5 sm:px-4">
        <div
          data-drag-handle="true"
          draggable
          onDragStart={onDragStartEntry}
          onDragEnd={onDragEndEntry}
          className="flex w-[60%] min-w-0 cursor-pointer items-center gap-2.5"
        >
          {entry.is_image && entry.kind === 'file' ? (
            <img
              src={rawUrl(account, entry.path, false)}
              alt=""
              loading="lazy"
              decoding="async"
              draggable={false}
              className={classNames('shrink-0 border border-white/[0.1] bg-[#000000] object-cover', sc.rowThumb)}
            />
          ) : (
            <EntryIcon
              entry={entry}
              className={classNames(
                'shrink-0',
                sc.rowIcon,
                entry.kind === 'dir' ? 'text-[#b3b3b3]' : 'text-[#8c8c8c]',
              )}
            />
          )}
          <span className={classNames('truncate', entry.kind === 'dir' ? 'font-medium text-white' : 'text-[#e5e5e5]')}>
            {entry.name}
          </span>
        </div>
      </td>
      <td className="tnum whitespace-nowrap px-2 py-1.5 text-right sm:px-3">
        <span className="whitespace-nowrap text-[#b3b3b3]">{formatSize(entry.size, entry.size_partial)}</span>
      </td>
      <td className="tnum hidden whitespace-nowrap px-3 py-1.5 text-[#8c8c8c] md:table-cell">
        {formatModified(entry.modified_ms)}
      </td>
      <td className="mono hidden px-3 py-1.5 text-[#8c8c8c] lg:table-cell">{entry.perms}</td>
      <td className="hidden px-3 py-1.5 text-[#8c8c8c] xl:table-cell">{entry.owner}</td>
      <td className="px-2 py-1.5 sm:px-4">
        <div className="flex items-center justify-end gap-0.5 opacity-100 transition-opacity duration-120 lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100">
          {(isContainerKey(account) ? entry.kind === 'file' : entry.kind !== 'dir') && (
            <IconButton label={`Download ${entry.name}`} icon={Download} onClick={(e) => { e.stopPropagation(); onDownload(); }} />
          )}
          <IconButton disabled={!!changeReason} title={changeReason || `Rename ${entry.name}`} label={`Rename ${entry.name}`} icon={Pencil} onClick={(e) => { e.stopPropagation(); onRename(); }} />
          <IconButton disabled={!!changeReason} title={changeReason || `Delete ${entry.name}`} label={`Delete ${entry.name}`} icon={Trash2} tone="danger" onClick={(e) => { e.stopPropagation(); onDelete(); }} />
        </div>
      </td>
    </tr>
  );
}

function GridTile({
  entry,
  account,
  uiScale,
  selected,
  dragging,
  dropTarget,
  springActive,
  onSelect,
  onOpen,
  onContextMenu,
  onDragStartEntry,
  onDragEndEntry,
  onDragEnterFolder,
  onDragOverFolder,
  onDragLeaveFolder,
}: EntryHandlers & {
  entry: FileEntry;
  account: string;
  uiScale: FileUiScale;
  selected: boolean;
  dragging: boolean;
  dropTarget: boolean;
  springActive: boolean;
}) {
  const sc = UI_SCALE_STYLES[uiScale];
  return (
    <div
      data-file-path={entry.path}
      role="button"
      tabIndex={0}
      aria-selected={selected}
      aria-label={entry.name}
      onClick={onSelect}
      onDoubleClick={onOpen}
      onContextMenu={onContextMenu}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onOpen();
      }}
      onDragEnter={(e) => {
        if (entry.kind === 'dir') {
          e.preventDefault();
          onDragEnterFolder();
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          onDragLeaveFolder();
        }
      }}
      onDragOver={(e) => {
        if (entry.kind === 'dir') {
          e.preventDefault();
          onDragOverFolder(e);
        }
      }}
      className={classNames(
        'cv-auto relative cursor-default border bg-[#0a0a0a] transition-[background-color,border-color] duration-150 ease-out',
        entry.is_hidden && 'opacity-75',
        dragging && 'opacity-45',
        selected ? 'border-[#2563eb] bg-[#161616]' : 'border-white/[0.09] hover:border-white/[0.2] hover:bg-[#111111]',
        dropTarget && 'border-dashed border-[#2563eb] bg-[#2563eb]/15',
      )}
    >
      {springActive && (
        <span
          className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-[2px] origin-left bg-[#2563eb]"
          style={{ animation: `rf-dwell ${SPRING_DELAY_MS}ms linear forwards` }}
        />
      )}
      <div className={classNames('flex items-center justify-center overflow-hidden bg-[#000000]', sc.gridThumbH)}>
        {entry.is_image && entry.kind === 'file' ? (
          <div
            data-drag-handle="true"
            draggable
            onDragStart={onDragStartEntry}
            onDragEnd={onDragEndEntry}
            className="h-full w-full cursor-pointer"
          >
            <img src={rawUrl(account, entry.path, false)} alt={entry.name} loading="lazy" decoding="async" draggable={false} className="h-full w-full object-cover" />
          </div>
        ) : (
          <div
            data-drag-handle="true"
            draggable
            onDragStart={onDragStartEntry}
            onDragEnd={onDragEndEntry}
            className="inline-flex cursor-pointer items-center justify-center p-1"
          >
            <EntryIcon entry={entry} className={classNames(entry.kind === 'dir' ? sc.gridFolder : sc.gridIcon, 'text-[#8c8c8c]')} />
          </div>
        )}
      </div>
      <div className="px-2 py-2 text-center">
        <span
          data-drag-handle="true"
          draggable
          onDragStart={onDragStartEntry}
          onDragEnd={onDragEndEntry}
          className={classNames('inline-block max-w-full cursor-pointer truncate align-top font-medium text-white', sc.gridText)}
          title={entry.name}
        >
          {entry.name}
        </span>
        <p className={classNames('tnum mt-0.5 text-center text-[#8c8c8c]', sc.gridMeta)}>
          {formatSize(entry.size, entry.size_partial)}
        </p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Preview panel                                                       */
/* ------------------------------------------------------------------ */

function MetaRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-white/[0.07] py-1.5 text-xs">
      <span className="shrink-0 text-[#8c8c8c]">{label}</span>
      <span className="mono min-w-0 break-all text-right text-[#e5e5e5]">{value}</span>
    </div>
  );
}

function PreviewPanel({
  entry,
  account,
  previewData,
  previewLoading,
  previewError,
  imageDims,
  onImageLoad,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  onClose,
  onOpen,
  onDownload,
  changeReason,
  onRename,
  onDelete,
}: {
  entry: FileEntry;
  account: string;
  previewData: FilePreviewResponse | null;
  previewLoading: boolean;
  previewError: string | null;
  imageDims: { w: number; h: number } | null;
  onImageLoad: (w: number, h: number) => void;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onOpen: () => void;
  onDownload: () => void;
  changeReason?: string;
  onRename: () => void;
  onDelete: () => void;
}) {
  const effectiveSize = previewData?.size ?? entry.size;
  const effectivePartial = previewData?.size_partial ?? entry.size_partial;

  return (
    <aside
      aria-label={`Preview ${entry.name}`}
      className="fixed inset-y-0 right-0 z-40 flex w-[min(92vw,380px)] shrink-0 flex-col border-l border-white/[0.09] bg-[#0a0a0a] [padding-bottom:env(safe-area-inset-bottom)] [padding-top:env(safe-area-inset-top)] lg:static lg:z-auto lg:w-[360px] lg:[padding-top:0]"
    >
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-white/[0.09] px-4">
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium text-white">{entry.name}</p>
          <p className="mono truncate text-[11px] text-[#8c8c8c]">{entry.path}</p>
        </div>
        {entry.is_image && hasPrev && <IconButton label="Previous image" icon={ArrowLeft} onClick={onPrev} />}
        {entry.is_image && hasNext && <IconButton label="Next image" icon={ArrowRight} onClick={onNext} />}
        <IconButton label="Close preview" icon={X} onClick={onClose} />
      </div>

      <div className="scroll-pane min-h-0 flex-1 overflow-y-auto p-4 space-y-4">
        {previewError && <Notice tone="rose">{previewError}</Notice>}

        {entry.is_image && entry.kind === 'file' && (
          <div className="flex min-h-[200px] items-center justify-center border border-white/[0.09] bg-[#000000] p-2">
            <img
              src={rawUrl(account, entry.path, false)}
              alt={entry.name}
              onLoad={(e) => onImageLoad(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)}
              className="max-h-[320px] max-w-full object-contain"
            />
          </div>
        )}

        {entry.kind === 'dir' && (
          <div className="flex h-28 items-center justify-center border border-white/[0.09] bg-[#000000]">
            <Folder className="size-12 text-[#8c8c8c]" />
          </div>
        )}

        {previewLoading && !previewData && entry.kind !== 'dir' && !entry.is_image && (
          <Skeleton className="h-40 w-full" />
        )}

        {previewData?.kind === 'text' && (
          <div className="border border-white/[0.09] bg-[#000000]">
            <div className="flex items-center justify-between border-b border-white/[0.07] px-3 py-1.5 font-mono text-[11px] text-[#8c8c8c]">
              <span>{previewData.encoding || 'UTF-8'}</span>
              {previewData.truncated && <span>Truncated</span>}
            </div>
            <pre className="mono max-h-[320px] overflow-auto p-3 text-[11px] leading-relaxed text-[#e5e5e5]">
              {previewData.content}
            </pre>
          </div>
        )}

        {/* Metadata (size shown cleanly without a bar) */}
        <div>
          <MetaRow label="Size" value={formatSize(effectiveSize, effectivePartial)} />
          {imageDims && <MetaRow label="Dimensions" value={`${imageDims.w} × ${imageDims.h}`} />}
          {previewData?.item_count !== undefined && previewData.item_count !== null && (
            <MetaRow label="Items" value={String(previewData.item_count)} />
          )}
          <MetaRow label="Type" value={entry.mime} />
          <MetaRow label="Perms" value={entry.perms} />
          <MetaRow label="Owner" value={`${entry.owner}:${entry.group}`} />
          <MetaRow label="Modified" value={formatModified(entry.modified_ms)} />
        </div>

        {/* Actions */}
        <div className="flex flex-wrap gap-2">
          {entry.kind === 'dir' ? (
            <Button size="sm" variant="primary" icon={FolderOpen} onClick={onOpen}>
              Open
            </Button>
          ) : (
            <Button size="sm" variant="primary" icon={Download} disabled={isContainerKey(account) && entry.kind !== 'file'} onClick={onDownload}>
              Download
            </Button>
          )}
          <Button size="sm" variant="secondary" icon={Pencil} disabled={!!changeReason} title={changeReason} onClick={onRename}>
            Rename
          </Button>
          <Button size="sm" variant="danger" icon={Trash2} disabled={!!changeReason} title={changeReason} onClick={onDelete}>
            Delete
          </Button>
        </div>
      </div>
    </aside>
  );
}
