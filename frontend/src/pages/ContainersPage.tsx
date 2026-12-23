import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Activity,
  Boxes,
  Container,
  Download,
  ExternalLink,
  FileCode2,
  FolderOpen,
  HardDrive,
  Image as ImageIcon,
  Info,
  Layers,
  Network,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  RotateCw,
  Save,
  ScrollText,
  Search,
  Server,
  Square,
  Store,
  Terminal,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { api, getErrorMessage } from '../lib/api';
import { useWebSocket } from '../lib/ws';
import { classNames, formatBytes, shortId } from '../lib/format';
import {
  containerStateLabel,
  containerStateTone,
  exitCodeLabel,
  formatCpuPct,
  healthTone,
  isContainerPaused,
  isContainerRunning,
  stackStatusTone,
  usageTextTone,
} from '../lib/container';
import {
  DEFAULT_COMPOSE_TEMPLATE,
  emptyService,
  nextServiceId,
  parseCompose,
  parseValidationError,
  serializeCompose,
  type ComposeModel,
  type ComposeService,
} from '../lib/compose';
import type {
  ContainerAction,
  ContainerInfo,
  ContainerStats,
  Engine,
  PodAction,
  PodInfo,
  RuntimeInfo,
  StackInfo,
} from '../types';
import {
  Badge,
  Button,
  buttonClasses,
  Card,
  EmptyState,
  EngineBadge,
  Field,
  IconButton,
  Modal,
  Notice,
  PageHeader,
  Skeleton,
  Spinner,
  StatusDot,
  Tabs,
  type BadgeTone,
} from '../components/ui';
import { LogsDrawer } from '../components/LogsDrawer';
import { ContainerInspectDrawer } from '../components/ContainerInspectDrawer';
import { ImagesTab, NetworksTab, VolumesTab } from '../components/ContainerResourcesTabs';
import { useConfirm } from '../components/Confirm';
import { useToast } from '../components/Toast';

type MainTab = 'containers' | 'stacks' | 'pods' | 'images' | 'volumes' | 'networks';

export function ContainersPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');
  const tab: MainTab =
    tabParam === 'stacks' ? 'stacks' :
    tabParam === 'pods' ? 'pods' :
    tabParam === 'images' ? 'images' :
    tabParam === 'volumes' ? 'volumes' :
    tabParam === 'networks' ? 'networks' :
    'containers';

  const [runtimes, setRuntimes] = useState<RuntimeInfo[] | null>(null);
  const [containers, setContainers] = useState<ContainerInfo[] | null>(null);
  const [runtimeErrors, setRuntimeErrors] = useState<string[]>([]);
  const [statsMap, setStatsMap] = useState<Record<string, ContainerStats>>({});
  const [liveStats, setLiveStats] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (silent = false, forceRefresh = false) => {
    if (!silent) setLoading(true);
    try {
      const url = forceRefresh ? '/api/containers?refresh=true' : '/api/containers';
      const cRes = await api<{ containers: ContainerInfo[]; runtimes?: RuntimeInfo[]; errors?: string[] }>(url);
      setContainers(cRes.containers ?? []);
      if (cRes.runtimes) setRuntimes(cRes.runtimes);
      setRuntimeErrors(cRes.errors ?? []);
      setError(null);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Real-time event-driven auto-refresh (debounced) over Docker/Podman /events stream.
  const eventTimer = useMemo(() => ({ id: null as number | null }), []);
  useWebSocket('/api/ws/containers/events', {
    onMessage: () => {
      if (eventTimer.id !== null) window.clearTimeout(eventTimer.id);
      eventTimer.id = window.setTimeout(() => {
        eventTimer.id = null;
        void load(true);
      }, 350);
    },
  });
  useEffect(() => () => { if (eventTimer.id !== null) window.clearTimeout(eventTimer.id); }, [eventTimer]);

  // Batched live container stats (single request for all running containers).
  useEffect(() => {
    if (tab !== 'containers' || !liveStats) return;
    let cancelled = false;
    const poll = () => {
      if (document.visibilityState === 'hidden') return;
      api<{ stats: ContainerStats[] }>('/api/containers/stats')
        .then((res) => {
          if (cancelled) return;
          const next: Record<string, ContainerStats> = {};
          for (const s of res.stats ?? []) next[`${s.runtime_id}:${s.id}`] = s;
          setStatsMap(next);
        })
        .catch(() => {});
    };
    poll();
    const id = window.setInterval(poll, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [tab, liveStats]);

  const setTab = (next: MainTab) => {
    const params = new URLSearchParams(searchParams);
    if (next === 'containers') params.delete('tab');
    else params.set('tab', next);
    setSearchParams(params, { replace: true });
    if (next === 'containers') void load(true);
  };

  const refresh = () => {
    void load(true, true);
  };

  return (
    <div className="space-y-5">
      <PageHeader title="Containers & Stacks" />

      <Tabs<MainTab>
        tabs={[
          { id: 'containers', label: 'Containers', icon: Boxes, count: containers?.length },
          { id: 'stacks', label: 'Compose Stacks', icon: Layers },
          { id: 'pods', label: 'Podman Pods', icon: Container },
          { id: 'images', label: 'Images', icon: ImageIcon },
          { id: 'volumes', label: 'Volumes', icon: HardDrive },
          { id: 'networks', label: 'Networks', icon: Network },
        ]}
        active={tab}
        onChange={setTab}
      />

      <div key={tab} className="animate-panel-in">
      {tab === 'containers' ? (
        <ContainersTab
          runtimes={runtimes}
          containers={containers}
          runtimeErrors={runtimeErrors}
          statsMap={statsMap}
          liveStats={liveStats}
          onToggleLiveStats={() => setLiveStats((v) => !v)}
          loading={loading}
          error={error}
          onRefresh={refresh}
          onReload={load}
        />
      ) : tab === 'pods' ? (
        <PodsTab runtimes={runtimes} />
      ) : tab === 'images' ? (
        <ImagesTab runtimes={runtimes} />
      ) : tab === 'volumes' ? (
        <VolumesTab runtimes={runtimes} />
      ) : tab === 'networks' ? (
        <NetworksTab runtimes={runtimes} />
      ) : (
        <StacksTab runtimes={runtimes} />
      )}
      </div>
    </div>
  );
}

/* ================================================================== */
/* Containers tab                                                      */
/* ================================================================== */

function ContainersTab({
  runtimes,
  containers,
  runtimeErrors,
  statsMap,
  liveStats,
  onToggleLiveStats,
  loading,
  error,
  onRefresh,
  onReload,
}: {
  runtimes: RuntimeInfo[] | null;
  containers: ContainerInfo[] | null;
  runtimeErrors: string[];
  statsMap: Record<string, ContainerStats>;
  liveStats: boolean;
  onToggleLiveStats: () => void;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onReload: (silent?: boolean, forceRefresh?: boolean) => Promise<void>;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();

  const [engineFilter, setEngineFilter] = useState<'all' | 'docker' | 'podman'>('all');
  const [ownerFilter, setOwnerFilter] = useState('all');
  const [stateFilter, setStateFilter] = useState<'all' | 'running' | 'stopped' | 'unhealthy'>('all');
  const [sortKey, setSortKey] = useState<'name' | 'state' | 'cpu' | 'mem' | 'created'>('name');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [bulkBusy, setBulkBusy] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [logsTarget, setLogsTarget] = useState<ContainerInfo | null>(null);
  const [inspectTarget, setInspectTarget] = useState<ContainerInfo | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);

  // Keyboard shortcuts: '/' focuses search, 'Escape' clears selection or search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inField = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      if (e.key === '/' && !inField && !logsTarget && !inspectTarget) {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === 'Escape' && !logsTarget && !inspectTarget && !inField) {
        if (selected.size > 0) setSelected(new Set());
        else if (query) setQuery('');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [logsTarget, inspectTarget, selected.size, query]);

  const keyOf = (c: ContainerInfo) => `${c.runtime_id}:${c.id}`;

  const owners = useMemo(() => {
    const set = new Set<string>();
    for (const c of containers ?? []) if (c.owner) set.add(c.owner);
    for (const r of runtimes ?? []) if (r.owner) set.add(r.owner);
    return Array.from(set).sort();
  }, [containers, runtimes]);

  const counts = useMemo(() => {
    const list = containers ?? [];
    return {
      all: list.length,
      docker: list.filter((c) => c.engine === 'docker').length,
      podman: list.filter((c) => c.engine === 'podman').length,
      unhealthy: list.filter((c) => c.health === 'unhealthy').length,
    };
  }, [containers]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (containers ?? []).filter((c) => {
      if (engineFilter !== 'all' && c.engine !== engineFilter) return false;
      if (ownerFilter !== 'all' && c.owner !== ownerFilter) return false;
      const running = isContainerRunning(c.state);
      if (stateFilter === 'running' && !running) return false;
      if (stateFilter === 'stopped' && running) return false;
      if (stateFilter === 'unhealthy' && c.health !== 'unhealthy') return false;
      if (q) {
        const haystack = [c.name, c.image, c.stack ?? '', c.owner, c.id, c.runtime_id, c.health ?? '', ...(c.ports ?? [])]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
    return [...list].sort((a, b) => {
      if (sortKey === 'cpu') return (statsMap[keyOf(b)]?.cpu_pct ?? -1) - (statsMap[keyOf(a)]?.cpu_pct ?? -1);
      if (sortKey === 'mem') return (statsMap[keyOf(b)]?.mem_used_bytes ?? -1) - (statsMap[keyOf(a)]?.mem_used_bytes ?? -1);
      if (sortKey === 'created') return (b.created || 0) - (a.created || 0);
      if (sortKey === 'state') {
        const rank = (s: string) => (s === 'running' ? 0 : s === 'paused' ? 1 : 2);
        return rank(a.state) - rank(b.state) || a.name.localeCompare(b.name);
      }
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });
  }, [containers, engineFilter, ownerFilter, stateFilter, query, sortKey, statsMap]);

  const clearFilters = () => {
    setEngineFilter('all');
    setOwnerFilter('all');
    setStateFilter('all');
    setQuery('');
  };
  const hasFilters = engineFilter !== 'all' || ownerFilter !== 'all' || stateFilter !== 'all' || query.trim() !== '';

  const allVisibleSelected = filtered.length > 0 && filtered.every((c) => selected.has(keyOf(c)));
  const someVisibleSelected = filtered.some((c) => selected.has(keyOf(c)));
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected && !allVisibleSelected;
    }
  }, [someVisibleSelected, allVisibleSelected]);

  const selectedContainers = useMemo(
    () => (containers ?? []).filter((c) => selected.has(keyOf(c))),
    [containers, selected],
  );
  const selectedHasRunning = selectedContainers.some((c) => isContainerRunning(c.state));
  const selectedHasStopped = selectedContainers.some((c) => !isContainerRunning(c.state));
  const toggleAllVisible = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const c of filtered) next.delete(keyOf(c));
      } else {
        for (const c of filtered) next.add(keyOf(c));
      }
      return next;
    });
  };
  const toggleOne = (c: ContainerInfo) => {
    const k = keyOf(c);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  };

  const doBulk = async (action: 'start' | 'stop' | 'restart' | 'remove') => {
    const chosen = (containers ?? []).filter((c) => selected.has(keyOf(c)));
    if (chosen.length === 0) return;
    if (action === 'remove') {
      const ok = await confirm({
        title: `Remove ${chosen.length} selected container${chosen.length === 1 ? '' : 's'}?`,
        description: 'Force-removes the selected containers. Images, volumes and compose files are left untouched.',
        confirmLabel: `Remove ${chosen.length}`,
        danger: true,
      });
      if (!ok) return;
    }
    setBulkBusy(true);
    try {
      const res = await api<{ ok_count: number; fail_count: number }>('/api/containers/bulk', {
        method: 'POST',
        body: {
          action,
          targets: chosen.map((c) => ({ runtime_id: c.runtime_id, id: c.id })),
        },
      });
      if (res.fail_count > 0) {
        toast.error(`Bulk ${action}: ${res.ok_count} succeeded, ${res.fail_count} failed`);
      } else {
        toast.success(`Bulk ${action} completed (${res.ok_count} container${res.ok_count === 1 ? '' : 's'})`);
      }
      setSelected(new Set());
      await onReload(true, true);
    } catch (err) {
      toast.error(`Bulk ${action} failed`, getErrorMessage(err));
    } finally {
      setBulkBusy(false);
    }
  };

  const doAction = async (c: ContainerInfo, action: ContainerAction) => {
    if (action === 'remove') {
      const ok = await confirm({
        title: `Remove container "${c.name}"?`,
        description: `This force-removes the container from ${c.engine} (${c.owner}). Images, volumes and compose files are left untouched.`,
        confirmLabel: 'Remove Container',
        danger: true,
      });
      if (!ok) return;
    }
    const key = keyOf(c);
    setBusy((prev) => ({ ...prev, [key]: true }));
    try {
      await api(
        `/api/containers/${encodeURIComponent(c.runtime_id)}/${encodeURIComponent(c.id)}/${action}`,
        { method: 'POST' },
      );
      const past: Record<ContainerAction, string> = {
        start: 'started',
        stop: 'stopped',
        restart: 'restarted',
        pause: 'paused',
        unpause: 'resumed',
        kill: 'killed',
        remove: 'removed',
      };
      toast.success(`${c.name} ${past[action]}`, `${c.engine} · ${c.runtime_id}`);
      if (action === 'remove') {
        if (logsTarget && keyOf(logsTarget) === key) setLogsTarget(null);
        if (inspectTarget && keyOf(inspectTarget) === key) setInspectTarget(null);
      }
      await onReload(true);
    } catch (err) {
      toast.error(`Could not ${action} ${c.name}`, getErrorMessage(err));
      await onReload(true);
    } finally {
      setBusy((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const openShell = (c: ContainerInfo) => {
    navigate(
      `/terminal?mode=container&runtime_id=${encodeURIComponent(c.runtime_id)}&container_id=${encodeURIComponent(c.id)}&name=${encodeURIComponent(c.name)}`,
    );
  };

  return (
    <div className="space-y-5">
      <RuntimesBar runtimes={runtimes} loading={loading} />

      {runtimeErrors.length > 0 && (
        <Notice tone="amber">
          Some runtimes reported errors: {runtimeErrors.join(' · ')}
        </Notice>
      )}

      {error && !containers && (
        <Notice
          tone="rose"
          action={
            <Button size="sm" variant="secondary" icon={RefreshCw} onClick={onRefresh}>
              Retry
            </Button>
          }
        >
          Could not load containers: {error}
        </Notice>
      )}

      {/* Filter bar */}
      <Card className="p-3.5">
        <div className="flex flex-col gap-3 xl:flex-row xl:items-center">
          <Tabs<'all' | 'docker' | 'podman'>
            tabs={[
              { id: 'all', label: 'All', count: counts.all },
              { id: 'docker', label: 'Docker', count: counts.docker },
              { id: 'podman', label: 'Podman', count: counts.podman },
            ]}
            active={engineFilter}
            onChange={setEngineFilter}
            className="shrink-0 self-start xl:self-auto"
          />

          <div className="flex flex-1 flex-wrap items-center gap-2">
            <select
              className="input h-8 w-auto min-w-[126px] flex-1 text-xs lg:flex-none"
              value={ownerFilter}
              onChange={(e) => setOwnerFilter(e.target.value)}
              aria-label="Filter by Linux owner"
            >
              <option value="all">All owners</option>
              {owners.map((o) => (
                <option key={o} value={o}>
                  Owner: {o}
                </option>
              ))}
            </select>
            <select
              className="input h-8 w-auto min-w-32 flex-1 text-xs lg:flex-none"
              value={stateFilter}
              onChange={(e) => setStateFilter(e.target.value as 'all' | 'running' | 'stopped' | 'unhealthy')}
              aria-label="Filter by state"
            >
              <option value="all">All states</option>
              <option value="running">Running</option>
              <option value="stopped">Stopped</option>
              <option value="unhealthy">Unhealthy{counts.unhealthy > 0 ? ` (${counts.unhealthy})` : ''}</option>
            </select>
            <select
              className="input h-8 w-auto min-w-[122px] flex-1 text-xs lg:flex-none"
              value={sortKey}
              onChange={(e) => setSortKey(e.target.value as 'name' | 'state' | 'cpu' | 'mem' | 'created')}
              aria-label="Sort containers"
            >
              <option value="name">Sort: Name</option>
              <option value="state">Sort: State</option>
              <option value="cpu">Sort: CPU %</option>
              <option value="mem">Sort: Memory</option>
              <option value="created">Sort: Newest</option>
            </select>
            <div className="relative min-w-[180px] flex-1 max-lg:order-first max-lg:w-full max-lg:basis-full">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#8c8c8c]" />
              <input
                ref={searchInputRef}
                className="input h-8 pl-8 pr-8 text-xs"
                placeholder="Search (/)"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search containers"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-[#8c8c8c] hover:text-white"
                  aria-label="Clear search"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </div>
            {hasFilters && (
              <Button variant="ghost" size="sm" icon={X} onClick={clearFilters}>
                Clear
              </Button>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2 text-[11px] text-[#8c8c8c]">
            <Button
              size="xs"
              variant={liveStats ? 'secondary' : 'ghost'}
              icon={Activity}
              aria-pressed={liveStats}
              onClick={onToggleLiveStats}
              title="Toggle live CPU/RAM stats polling"
            >
              Stats
            </Button>
            <span className="font-mono tnum">
              {filtered.length}/{containers?.length ?? 0}
            </span>
            <IconButton label="Reload containers" icon={RefreshCw} loading={loading && !containers} onClick={onRefresh} />
          </div>
        </div>
      </Card>

      {/* Sticky state-aware bulk action bar */}
      {selected.size > 0 && (
        <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border border-white/[0.14] bg-[#161616] px-4 py-2.5">
          <div className="flex items-center gap-2 text-xs text-white">
            <Badge tone="brand">{selected.size} selected</Badge>
            <button type="button" onClick={() => setSelected(new Set())} className="text-[#93c5fd] hover:underline">
              Clear
            </button>
            <span className="hidden text-[11px] text-[#8c8c8c] sm:inline">Esc to clear</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="xs" variant="secondary" icon={Play} disabled={bulkBusy || !selectedHasStopped} onClick={() => void doBulk('start')}>
              Start
            </Button>
            <Button size="xs" variant="secondary" icon={RotateCw} disabled={bulkBusy || !selectedHasRunning} onClick={() => void doBulk('restart')}>
              Restart
            </Button>
            <Button size="xs" variant="secondary" icon={Square} disabled={bulkBusy || !selectedHasRunning} onClick={() => void doBulk('stop')}>
              Stop
            </Button>
            <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-white/[0.12]" />
            <Button size="xs" variant="danger" icon={Trash2} loading={bulkBusy} onClick={() => void doBulk('remove')}>
              Remove
            </Button>
          </div>
        </div>
      )}

      {/* List */}
      {loading && !containers ? (
        <Card className="space-y-3 p-5">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </Card>
      ) : !containers || containers.length === 0 ? (
        <EmptyState
          icon={Container}
          title="No containers found"
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Link to="/appstore" className={buttonClasses('primary', 'sm')}>
                <Store className="size-4" />
                Browse Docker Hub
              </Link>
            </div>
          }
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={Search}
          title="No containers match your filters"
          action={
            <Button variant="secondary" size="sm" icon={X} onClick={clearFilters}>
              Clear filters
            </Button>
          }
        />
      ) : (
        <>
          {/* Desktop table (lg+ to avoid horizontal scroll on 1024-1280px laptops) */}
          <Card className="hidden overflow-hidden lg:block">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-white/[0.08] bg-white/[0.02] text-xs text-[#8c8c8c]">
                    <th className="w-9 px-3 py-2.5">
                      <input
                        ref={selectAllRef}
                        type="checkbox"
                        checked={allVisibleSelected}
                        onChange={toggleAllVisible}
                        aria-label="Select all visible containers"
                      />
                    </th>
                    <th className="px-3 py-2.5 font-semibold" aria-sort={sortKey === 'name' ? 'ascending' : 'none'}>
                      <button type="button" onClick={() => setSortKey('name')} className={classNames('hover:text-white', sortKey === 'name' && 'text-white')}>
                        Container {sortKey === 'name' ? '↑' : ''}
                      </button>
                    </th>
                    <th className="px-3 py-2.5 font-semibold">Engine</th>
                    <th className="px-3 py-2.5 font-semibold" aria-sort={sortKey === 'state' ? 'ascending' : 'none'}>
                      <button type="button" onClick={() => setSortKey('state')} className={classNames('hover:text-white', sortKey === 'state' && 'text-white')}>
                        State {sortKey === 'state' ? '↑' : ''}
                      </button>
                    </th>
                    <th className="w-[152px] px-3 py-2.5 font-semibold" aria-sort={sortKey === 'cpu' || sortKey === 'mem' ? 'descending' : 'none'}>
                      <div className="flex items-center gap-2">
                        <button type="button" onClick={() => setSortKey('cpu')} className={classNames('hover:text-white', sortKey === 'cpu' && 'text-white')}>
                          CPU{sortKey === 'cpu' ? ' ↓' : ''}
                        </button>
                        <span>/</span>
                        <button type="button" onClick={() => setSortKey('mem')} className={classNames('hover:text-white', sortKey === 'mem' && 'text-white')}>
                          Mem{sortKey === 'mem' ? ' ↓' : ''}
                        </button>
                      </div>
                    </th>
                    <th className="px-3 py-2.5 font-semibold">Ports</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.06]">
                  {filtered.map((c) => {
                    const rowKey = keyOf(c);
                    const busyRow = Boolean(busy[rowKey]);
                    const st = statsMap[rowKey];
                    const isChecked = selected.has(rowKey);
                    const cpuPct = Math.min(100, Math.max(0, st?.cpu_pct ?? 0));
                    const memPct = st && st.mem_limit_bytes > 0 ? Math.min(100, Math.max(0, st.mem_pct ?? 0)) : 0;
                    return (
                      <tr
                        key={rowKey}
                        onClick={(e) => {
                          if ((e.target as HTMLElement).closest('button, a, input, select')) return;
                          setInspectTarget(c);
                        }}
                        className={classNames(
                          'group cursor-pointer transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-white/[0.03]',
                          isChecked && 'bg-[#2563eb]/[0.06]',
                        )}
                      >
                        <td className="px-3 pt-[15px] align-top">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => toggleOne(c)}
                            aria-label={`Select ${c.name}`}
                          />
                        </td>
                        <td className="max-w-[270px] px-3 py-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setInspectTarget(c)}
                              className="truncate text-left text-[13px] font-semibold text-[#ffffff] hover:text-[#93c5fd] hover:underline"
                            >
                              {c.name}
                            </button>
                            {c.stack && c.stack !== c.name && (
                              <Link to={`/containers?tab=stacks&stack=${encodeURIComponent(c.stack)}`} className="shrink-0">
                                <Badge tone="zinc" className="hover:border-white/25 hover:text-white">
                                  <Layers className="size-2.5" />
                                  {c.stack}
                                </Badge>
                              </Link>
                            )}
                            {c.update_available && (
                              <Link to="/updates" className="shrink-0">
                                <Badge tone="amber">Update</Badge>
                              </Link>
                            )}
                          </div>
                          <p className="mt-0.5 truncate font-mono text-[11px] text-[#b3b3b3]" title={c.image}>
                            {c.image}
                          </p>
                          <p className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-[#8c8c8c]" title={c.id}>
                            <span>{shortId(c.id, 12)}</span>
                            <span>·</span>
                            <span className="inline-flex items-center gap-1">
                              <User className="size-2.5" />
                              {c.owner || 'root'}
                            </span>
                          </p>
                        </td>
                        <td className="px-3 pt-3.5 align-top">
                          <EngineBadge engine={c.engine} />
                        </td>
                        <td className="max-w-[180px] px-3 py-3 align-top">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone={containerStateTone(c.state)} dot>
                              <span className="capitalize">{containerStateLabel(c.state)}</span>
                            </Badge>
                            {c.health && (
                              <Badge tone={healthTone(c.health)} className="border-0 bg-transparent px-0">
                                <span className="capitalize">{c.health}</span>
                              </Badge>
                            )}
                            {c.state === 'exited' && c.exit_code !== null && c.exit_code !== undefined && c.exit_code !== 0 && (
                              <Badge tone="rose" className="border-0 bg-transparent px-0">
                                {exitCodeLabel(c.exit_code)}
                              </Badge>
                            )}
                          </div>
                          <p className="mt-1 truncate text-[11px] text-[#8c8c8c]" title={c.status}>
                            {c.status || '—'}
                          </p>
                        </td>
                        <td className="w-[140px] whitespace-nowrap px-3 py-3 align-top font-mono text-[11px] tnum">
                          {isContainerRunning(c.state) && st ? (
                            <div className="space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[#8c8c8c]">CPU</span>
                                <span className={usageTextTone(cpuPct)}>
                                  {formatCpuPct(st.cpu_pct)}
                                </span>
                              </div>
                              <div
                                className="flex items-center justify-between gap-2"
                                title={st.mem_limit_bytes > 0 ? `${Math.round(memPct)}% of ${formatBytes(st.mem_limit_bytes)}` : undefined}
                              >
                                <span className="text-[#8c8c8c]">MEM</span>
                                <span className={usageTextTone(st.mem_limit_bytes > 0 ? memPct : null)}>
                                  {formatBytes(st.mem_used_bytes)}
                                </span>
                              </div>
                            </div>
                          ) : (
                            <span className="text-[#8c8c8c]">—</span>
                          )}
                        </td>
                        <td className="max-w-[190px] px-3 py-3 align-top">
                          <PortChips ports={c.ports ?? []} />
                        </td>
                        <td className="px-3 py-3 align-top">
                          <div className="flex items-center justify-end gap-1">
                            {busyRow ? (
                              <span className="flex size-8 items-center justify-center">
                                <Spinner className="size-4" />
                              </span>
                            ) : (
                              <ContainerActionButtons
                                c={c}
                                onAction={(cc, a) => void doAction(cc, a)}
                                onLogs={setLogsTarget}
                                onInspect={setInspectTarget}
                                onShell={openShell}
                              />
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>

          {/* Mobile & tablet cards (<lg) */}
          <div className="space-y-3 lg:hidden">
            {filtered.map((c) => {
              const rowKey = keyOf(c);
              const busyRow = Boolean(busy[rowKey]);
              const st = statsMap[rowKey];
              const isChecked = selected.has(rowKey);
              return (
                <Card key={rowKey} className={classNames('min-w-0 p-3 sm:p-4', isChecked && 'border-white/[0.24] bg-[#161616]')}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <input
                        type="checkbox"
                        className="mt-1 shrink-0"
                        checked={isChecked}
                        onChange={() => toggleOne(c)}
                        aria-label={`Select ${c.name}`}
                      />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setInspectTarget(c)}
                            className="truncate text-left text-sm font-semibold text-[#ffffff] hover:text-[#93c5fd]"
                          >
                            {c.name}
                          </button>
                          {c.stack && c.stack !== c.name && <Badge tone="zinc">{c.stack}</Badge>}
                          {c.health && <Badge tone={healthTone(c.health)}>{c.health}</Badge>}
                          {c.update_available && (
                            <Link to="/updates">
                              <Badge tone="amber">Update</Badge>
                            </Link>
                          )}
                        </div>
                        <p className="mt-1 truncate font-mono text-[11px] text-[#b3b3b3]">{c.image}</p>
                      </div>
                    </div>
                    <Badge tone={containerStateTone(c.state)} dot>
                      <span className="capitalize">{containerStateLabel(c.state)}</span>
                    </Badge>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-[#b3b3b3]">
                    <EngineBadge engine={c.engine} />
                    <span className="inline-flex items-center gap-1 font-mono">
                      <User className="size-3 text-[#8c8c8c]" />
                      {c.owner || 'root'}
                    </span>
                    {st && isContainerRunning(c.state) && (
                      <>
                        <span className="text-[#8c8c8c]">·</span>
                        <span className="font-mono tnum">
                          <span className={usageTextTone(st.cpu_pct)}>{formatCpuPct(st.cpu_pct)}</span>
                          <span className="text-[#8c8c8c]"> · </span>
                          <span className={usageTextTone(st.mem_limit_bytes > 0 ? st.mem_pct : null)}>{formatBytes(st.mem_used_bytes)}</span>
                        </span>
                      </>
                    )}
                  </div>

                  {(c.ports ?? []).length > 0 && (
                    <div className="mt-2.5">
                      <PortChips ports={c.ports} />
                    </div>
                  )}

                  <div className="mt-3 flex items-center justify-end gap-1 border-t border-white/[0.06] pt-2.5">
                    {busyRow ? (
                      <Spinner className="size-4" />
                    ) : (
                      <ContainerActionButtons
                        c={c}
                        onAction={(cc, a) => void doAction(cc, a)}
                        onLogs={setLogsTarget}
                        onInspect={setInspectTarget}
                        onShell={openShell}
                      />
                    )}
                  </div>
                </Card>
              );
            })}
          </div>
        </>
      )}

      {logsTarget && (
        <LogsDrawer
          key={keyOf(logsTarget)}
          container={logsTarget}
          onClose={() => setLogsTarget(null)}
        />
      )}

      {inspectTarget && (
        <ContainerInspectDrawer
          key={keyOf(inspectTarget)}
          container={inspectTarget}
          initialStats={statsMap[keyOf(inspectTarget)]}
          onClose={() => setInspectTarget(null)}
          onAction={(cc, a) => void doAction(cc, a)}
          onLogs={(cc) => {
            setInspectTarget(null);
            setLogsTarget(cc);
          }}
          onChanged={() => void onReload(true, true)}
        />
      )}
    </div>
  );
}

function middleTruncate(str: string, max = 38): string {
  if (!str || str.length <= max) return str;
  const keep = Math.max(8, Math.floor((max - 1) / 2));
  return `${str.slice(0, keep)}…${str.slice(-keep)}`;
}

function parsePublishedTcpPort(p: string): { hostPort: number; containerPort: number } | null {
  const arrow = p.indexOf('->');
  if (arrow === -1) return null;
  const left = p.slice(0, arrow);
  const right = p.slice(arrow + 2);
  const proto = (right.split('/')[1] || 'tcp').toLowerCase();
  if (proto !== 'tcp') return null;
  const hostPort = Number(left.includes(':') ? left.slice(left.lastIndexOf(':') + 1) : left);
  const containerPort = Number(right.split('/')[0]);
  if (!Number.isInteger(hostPort) || hostPort <= 0 || !Number.isInteger(containerPort) || containerPort <= 0) {
    return null;
  }
  return { hostPort, containerPort };
}

function PortChips({ ports }: { ports: string[] }) {
  const toast = useToast();
  if (!ports || ports.length === 0) return <span className="text-xs text-[#8c8c8c]">—</span>;
  const shown = ports.slice(0, 2);
  const rest = ports.length - shown.length;
  const copyPort = (p: string) => {
    const arrow = p.indexOf('->');
    const target = arrow > 0 ? p.slice(0, arrow).replace(/^0\.0\.0\.0:/, '') : p;
    navigator.clipboard?.writeText(target).then(
      () => toast.success(`Copied ${target}`),
      () => {},
    );
  };
  return (
    <div className="flex flex-wrap gap-1" title={ports.join('\n')}>
      {shown.map((p) => {
        const parsed = parsePublishedTcpPort(p);
        if (parsed) {
          const isHttps = parsed.containerPort === 443 || parsed.containerPort === 8443 || parsed.containerPort === 9443 || parsed.hostPort === 443;
          const href = `${isHttps ? 'https' : 'http'}://${window.location.hostname}:${parsed.hostPort}`;
          return (
            <span key={p} className="inline-flex max-w-full items-center border border-white/[0.1] bg-[#000000]">
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => e.stopPropagation()}
                title={`Open ${href}`}
                className="inline-flex max-w-full items-center gap-1 truncate px-1.5 py-0.5 font-mono text-[11px] text-[#b3b3b3] transition-colors hover:text-[#93c5fd]"
              >
                <span className="truncate">{p}</span>
                <ExternalLink className="size-2.5 shrink-0 opacity-70" />
              </a>
            </span>
          );
        }
        return (
          <button
            key={p}
            type="button"
            onClick={() => copyPort(p)}
            title={`Click to copy ${p}`}
            className="max-w-full truncate border border-white/[0.1] bg-[#000000] px-1.5 py-0.5 font-mono text-[11px] text-[#b3b3b3] transition-colors hover:border-[#2563eb]/50 hover:text-[#93c5fd]"
          >
            {p}
          </button>
        );
      })}
      {rest > 0 && (
        <span className="border border-white/[0.1] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[11px] text-[#b3b3b3]">
          +{rest}
        </span>
      )}
    </div>
  );
}

function ContainerActionButtons({
  c,
  onAction,
  onLogs,
  onInspect,
  onShell,
}: {
  c: ContainerInfo;
  onAction: (c: ContainerInfo, action: ContainerAction) => void;
  onLogs: (c: ContainerInfo) => void;
  onInspect: (c: ContainerInfo) => void;
  onShell: (c: ContainerInfo) => void;
}) {
  const navigate = useNavigate();
  const running = isContainerRunning(c.state);
  const paused = isContainerPaused(c.state);
  return (
    <div className="flex items-center justify-end gap-0.5">
      {running && (
        <>
          <IconButton label="Restart" icon={RotateCw} onClick={() => onAction(c, 'restart')} />
          <IconButton label="Stop" icon={Square} tone="danger" onClick={() => onAction(c, 'stop')} />
        </>
      )}
      {paused && (
        <>
          <IconButton label="Unpause" icon={Play} tone="success" onClick={() => onAction(c, 'unpause')} />
          <IconButton label="Stop" icon={Square} tone="danger" onClick={() => onAction(c, 'stop')} />
        </>
      )}
      {!running && !paused && (
        <IconButton label="Start" icon={Play} tone="success" onClick={() => onAction(c, 'start')} />
      )}
      <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-white/[0.09]" />
      <IconButton label="Inspect container" icon={Info} onClick={() => onInspect(c)} />
      <IconButton
        label="Browse container files"
        icon={FolderOpen}
        onClick={() => navigate(`/files?${new URLSearchParams({ runtime_id: c.runtime_id, container_id: c.id, path: '/' })}`)}
      />
      <IconButton label="View live logs" icon={ScrollText} onClick={() => onLogs(c)} />
      {running && <IconButton label="Open shell in Terminal" icon={Terminal} onClick={() => onShell(c)} />}
      <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-white/[0.09]" />
      <IconButton label="Remove container" icon={Trash2} tone="danger" className="text-[#e57376]/75" onClick={() => onAction(c, 'remove')} />
    </div>
  );
}

function RuntimesBar({ runtimes, loading }: { runtimes: RuntimeInfo[] | null; loading: boolean }) {
  const availableCount = (runtimes ?? []).filter((r) => r.available).length;
  return (
    <section aria-label="Detected runtimes">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 className="text-xs font-medium text-[#8c8c8c]">
          Detected container runtimes
        </h2>
        {runtimes && (
          <span className="font-mono text-[11px] text-[#8c8c8c]">
            {availableCount} of {runtimes.length} socket{runtimes.length === 1 ? '' : 's'} available
          </span>
        )}
      </div>
      {loading && !runtimes ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-[92px]" />
          ))}
        </div>
      ) : !runtimes || runtimes.length === 0 ? (
        <Notice tone="amber">
          No container runtimes detected. Install Docker or Podman (rootful or rootless) on the host, then refresh.
        </Notice>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {runtimes.map((r) => {
            const isPodman = r.engine === 'podman';
            const label = isPodman
              ? r.scope === 'rootless'
                ? `Rootless Podman · ${r.owner}`
                : 'Rootful Podman'
              : r.scope === 'rootless'
                ? `Rootless Docker · ${r.owner}`
                : 'Docker Engine';
            return (
              <div
                key={r.id}
                className={classNames('card flex min-w-0 flex-col p-3.5', !r.available && 'border-white/[0.12]')}
                title={r.error ?? r.socket}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <div className="flex size-8 shrink-0 items-center justify-center border border-white/[0.09] bg-white/[0.03] text-[#d4d4d4]">
                    {isPodman ? <Container className="size-4" /> : <Server className="size-4" />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-[#ffffff]">{label}</p>
                    <p className="truncate font-mono text-[11px] text-[#8c8c8c]" title={r.socket}>
                      {middleTruncate(r.socket, 34)}
                    </p>
                  </div>
                  <Badge tone={r.available ? 'emerald' : 'rose'} dot className="shrink-0">
                    {r.available ? 'Ready' : 'Offline'}
                  </Badge>
                </div>
                <div className="mt-2.5 flex items-center justify-between gap-2 text-[11px]">
                  <span className="shrink-0 font-mono text-[#8c8c8c]">
                    {r.version ? `v${r.version.replace(/^v/, '')}` : r.id}
                  </span>
                  {r.error ? (
                    <span className="truncate text-[#f59ea0]" title={r.error}>
                      {r.error}
                    </span>
                  ) : (
                    <span className="font-mono text-[#8c8c8c]">uid {r.uid ?? '—'}</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/* ================================================================== */
/* Compose Stacks tab                                                  */
/* ================================================================== */

function StacksTab({ runtimes }: { runtimes: RuntimeInfo[] | null }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [searchParams] = useSearchParams();
  const requestedStack = searchParams.get('stack');

  const [stacks, setStacks] = useState<StackInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [draftName, setDraftName] = useState('');
  const [draftEngine, setDraftEngine] = useState<Engine>('podman');
  const [draftOwner, setDraftOwner] = useState('root');
  const [composeText, setComposeText] = useState(DEFAULT_COMPOSE_TEMPLATE);
  const [editorMode, setEditorMode] = useState<'visual' | 'yaml' | 'env'>('visual');
  const [envText, setEnvText] = useState('');
  const [envRedacted, setEnvRedacted] = useState(false);
  const [envSaving, setEnvSaving] = useState(false);
  const [stackActionBusy, setStackActionBusy] = useState<string | null>(null);
  const [actionOutput, setActionOutput] = useState<{ title: string; output: string; ok: boolean } | null>(null);
  const [visualModel, setVisualModel] = useState<ComposeModel | null>(null);
  const [composeError, setComposeError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savingMode, setSavingMode] = useState<'save' | 'deploy' | null>(null);

  const selectedStack = stacks?.find((s) => s.name === selectedName) ?? null;

  const makeServiceId = useCallback(() => nextServiceId(), []);

  const loadStacks = useCallback(async (silent = false): Promise<StackInfo[] | null> => {
    if (!silent) setLoading(true);
    try {
      const res = await api<{ stacks: StackInfo[] }>('/api/stacks');
      const list = res.stacks ?? [];
      setStacks(list);
      setError(null);
      return list;
    } catch (err) {
      setError(getErrorMessage(err));
      return null;
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadStacks();
  }, [loadStacks]);

  const openStack = useCallback((stack: StackInfo) => {
    setSelectedName(stack.name);
    setCreating(false);
    setDraftName(stack.name);
    setDraftEngine(stack.engine);
    setDraftOwner(stack.owner || 'root');
    setComposeText(stack.compose_yaml || '');
    setComposeError(null);
    setSaveError(null);
    setEnvText('');
    setEnvRedacted(false);
    api<{ content: string; redacted: boolean }>(`/api/stacks/${encodeURIComponent(stack.name)}/env`)
      .then((res) => {
        setEnvText(res.content ?? '');
        setEnvRedacted(Boolean(res.redacted));
      })
      .catch(() => {});
    try {
      const model = parseCompose(stack.compose_yaml || '', makeServiceId);
      setVisualModel(model);
      setEditorMode('visual');
    } catch {
      setVisualModel(null);
      setEditorMode('yaml');
    }
  }, [makeServiceId]);

  // Auto-select requested ?stack= or the first stack when nothing valid is selected
  useEffect(() => {
    if (!stacks || creating) return;
    if (requestedStack && selectedName !== requestedStack) {
      const target = stacks.find((s) => s.name === requestedStack);
      if (target) {
        openStack(target);
        return;
      }
    }
    if (selectedName && stacks.some((s) => s.name === selectedName)) return;
    if (stacks.length > 0) openStack(stacks[0]);
    else if (!selectedName) setVisualModel(null);
  }, [stacks, creating, selectedName, requestedStack, openStack]);

  const startCreate = () => {
    const available = (runtimes ?? []).filter((r) => r.available);
    const engine: Engine =
      available.find((r) => r.engine === 'podman')?.engine ?? available[0]?.engine ?? 'podman';
    setCreating(true);
    setSelectedName(null);
    setDraftName('');
    setDraftEngine(engine);
    setDraftOwner('root');
    setComposeText(DEFAULT_COMPOSE_TEMPLATE);
    setComposeError(null);
    setSaveError(null);
    setEnvText('');
    setEnvRedacted(false);
    try {
      const model = parseCompose(DEFAULT_COMPOSE_TEMPLATE, makeServiceId);
      setVisualModel(model);
      setEditorMode('visual');
    } catch {
      setVisualModel(null);
      setEditorMode('yaml');
    }
  };

  const refresh = () => {
    setRefreshing(true);
    void loadStacks(true);
  };

  const switchMode = (next: 'visual' | 'yaml' | 'env') => {
    if (next === editorMode) return;
    if (next === 'yaml' || next === 'env') {
      setEditorMode(next);
      return;
    }
    try {
      const model = parseCompose(composeText, makeServiceId);
      setVisualModel(model);
      setComposeError(null);
      setEditorMode('visual');
    } catch (err) {
      setComposeError(getErrorMessage(err));
    }
  };

  const runStackAction = async (stack: StackInfo, action: 'start' | 'stop' | 'restart' | 'pull') => {
    setStackActionBusy(action);
    setSaveError(null);
    try {
      const res = await api<{ ok: boolean; output: string }>(`/api/stacks/${encodeURIComponent(stack.name)}/${action}`, {
        method: 'POST',
      });
      if (!res.ok) {
        const detail = (res.output || '').trim();
        setSaveError(detail || `Stack ${action} failed`);
        setActionOutput({ title: `${stack.name} · ${action}`, output: detail || 'Command failed with no output.', ok: false });
        toast.error(`Stack ${action} failed`, detail || undefined);
      } else {
        const detail = (res.output || '').trim();
        if (detail) setActionOutput({ title: `${stack.name} · ${action}`, output: detail, ok: true });
        toast.success(`Stack "${stack.name}" ${action === 'pull' ? 'pulled' : `${action}ed`}`);
      }
      await loadStacks(true);
    } catch (err) {
      const msg = getErrorMessage(err);
      setSaveError(msg);
      toast.error(`Stack ${action} failed`, msg);
    } finally {
      setStackActionBusy(null);
    }
  };

  const saveEnvFile = async () => {
    if (!selectedStack || envRedacted) return;
    setEnvSaving(true);
    setSaveError(null);
    try {
      await api(`/api/stacks/${encodeURIComponent(selectedStack.name)}/env`, {
        method: 'PUT',
        body: { content: envText },
      });
      toast.success(`Saved .env for "${selectedStack.name}"`, 'Mode 0600');
      await loadStacks(true);
    } catch (err) {
      const msg = getErrorMessage(err);
      setSaveError(msg);
      toast.error('Could not save .env', msg);
    } finally {
      setEnvSaving(false);
    }
  };

  const commitModel = (next: ComposeModel) => {
    setVisualModel(next);
    setComposeText(serializeCompose(next));
    setComposeError(null);
    setSaveError(null);
  };

  const mutateService = (id: string, fn: (svc: ComposeService) => ComposeService) => {
    if (!visualModel) return;
    commitModel({
      ...visualModel,
      services: visualModel.services.map((s) => (s.id === id ? fn(s) : s)),
    });
  };

  const addService = () => {
    if (!visualModel) return;
    const names = new Set(visualModel.services.map((s) => s.name));
    let n = visualModel.services.length + 1;
    let name = `service-${n}`;
    while (names.has(name)) {
      n += 1;
      name = `service-${n}`;
    }
    commitModel({ ...visualModel, services: [...visualModel.services, emptyService(name)] });
  };

  const removeService = async (svc: ComposeService) => {
    if (!visualModel) return;
    const ok = await confirm({
      title: `Remove service "${svc.name || 'unnamed'}"?`,
      description: 'Removes the service from the visual form and regenerated compose.yaml. Nothing changes on the host until you save.',
      confirmLabel: 'Remove Service',
      danger: true,
    });
    if (!ok) return;
    commitModel({ ...visualModel, services: visualModel.services.filter((s) => s.id !== svc.id) });
  };

  const saveStack = async (deploy: boolean) => {
    setSaveError(null);
    const name = (creating ? draftName : selectedName ?? '').trim();
    if (!name) {
      setSaveError('Give your stack a name');
      return;
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) {
      setSaveError('Letters, numbers, dots, dashes and underscores only');
      return;
    }
    const yamlError = parseValidationError(composeText);
    if (yamlError) {
      setSaveError(yamlError);
      setEditorMode('yaml');
      return;
    }
    setSavingMode(deploy ? 'deploy' : 'save');
    try {
      if (creating) {
        const owner = draftEngine === 'podman' ? draftOwner.trim() || 'root' : null;
        const res = await api<{ deployed?: boolean; output?: string }>('/api/stacks', {
          method: 'POST',
          body: {
            name,
            engine: draftEngine,
            owner,
            compose_yaml: composeText,
            deploy,
          },
        });
        if (deploy && res.deployed === false) {
          const detail = (res.output || '').trim();
          const msg = detail
            ? `Stack saved, but ${draftEngine} could not start it. ${detail}`
            : `Stack saved, but ${draftEngine} could not start it.`;
          setSaveError(msg);
          toast.error('Saved but not started', msg);
        } else {
          toast.success(
            deploy ? `Stack "${name}" deployed` : `Stack "${name}" saved`,
            deploy ? `Started on ${draftEngine}${owner ? ` as ${owner}` : ''}` : undefined,
          );
        }
        const list = await loadStacks(true);
        setCreating(false);
        setSelectedName(list?.some((s) => s.name === name) ? name : null);
      } else {
        const res = await api<{ deployed?: boolean; output?: string }>(`/api/stacks/${encodeURIComponent(name)}`, {
          method: 'PUT',
          body: { compose_yaml: composeText, engine: draftEngine, redeploy: deploy },
        });
        if (deploy && res.deployed === false) {
          const detail = (res.output || '').trim();
          const msg = detail
            ? `Changes saved, but ${draftEngine} could not redeploy. ${detail}`
            : `Changes saved, but ${draftEngine} could not redeploy.`;
          setSaveError(msg);
          toast.error('Saved but not redeployed', msg);
        } else {
          toast.success(
            deploy ? `Stack "${name}" redeployed` : `Stack "${name}" saved`,
            deploy ? 'Containers recreated' : 'Changes saved',
          );
        }
        await loadStacks(true);
      }
    } catch (err) {
      const msg = getErrorMessage(err);
      setSaveError(msg);
      toast.error(deploy ? 'Deploy failed' : 'Save failed', msg);
    } finally {
      setSavingMode(null);
    }
  };

  const deleteStack = async (stack: StackInfo) => {
    const ok = await confirm({
      title: `Delete stack "${stack.name}"?`,
      description: 'This removes the stack’s containers, Compose files and DSD metadata. Volumes and other files in the stack folder are kept.',
      confirmLabel: 'Delete Stack',
      danger: true,
    });
    if (!ok) return;
    setDeleting(true);
    try {
      await api(`/api/stacks/${encodeURIComponent(stack.name)}?remove_files=compose`, { method: 'DELETE' });
      setSelectedName(null);
      const refreshed = await loadStacks(true);
      if (!refreshed) {
        toast.error('Could not verify deletion', 'Refresh the stack list to check the result.');
      } else if (refreshed.some(s => s.name === stack.name)) {
        toast.error('Could not delete stack', 'The stack is still listed after deletion.');
      } else {
        toast.success(`Stack "${stack.name}" deleted`);
      }
    } catch (err) {
      toast.error('Could not delete stack', getErrorMessage(err));
    } finally {
      setDeleting(false);
    }
  };

  const ownerOptions = useMemo(() => {
    const set = new Set<string>(['root']);
    for (const r of runtimes ?? []) if (r.owner) set.add(r.owner);
    return Array.from(set);
  }, [runtimes]);

  const editorOpen = creating || Boolean(selectedStack);
  const busy = savingMode !== null;

  return (
    <div className="grid gap-4 xl:grid-cols-[290px_minmax(0,1fr)]">
      {/* Stack list */}
      <Card className="flex max-h-[calc(100vh-230px)] min-h-[280px] flex-col p-3 xl:sticky xl:top-4">
        <div className="flex items-center justify-between gap-2 px-1 pb-2.5">
          <div>
            <h2 className="text-sm font-semibold text-[#ffffff]">Stacks</h2>
            <p className="text-[11px] text-[#8c8c8c]">
              {stacks ? `${stacks.length} compose stack${stacks.length === 1 ? '' : 's'}` : 'Loading…'}
            </p>
          </div>
          <div className="flex items-center gap-1">
            <IconButton label="Reload stacks" icon={RefreshCw} loading={refreshing} onClick={refresh} />
            <Button size="sm" variant="primary" icon={Plus} onClick={startCreate}>
              New
            </Button>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-0.5">
          {loading && !stacks ? (
            <div className="space-y-2">
              {Array.from({ length: 3 }).map((_, i) => (
                <Skeleton key={i} className="h-[72px] rounded-xl" />
              ))}
            </div>
          ) : error && !stacks ? (
            <Notice tone="rose">{error}</Notice>
          ) : !stacks || stacks.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/10 px-3 py-6 text-center text-xs text-[#8c8c8c]">
              No compose stacks yet.
              <br />
              Create one to get started.
            </div>
          ) : (
            stacks.map((s) => {
              const active = !creating && selectedName === s.name;
              return (
                <button
                  key={s.name}
                  type="button"
                  onClick={() => openStack(s)}
                  className={classNames(
                    'w-full rounded-xl border p-3 text-left transition-[background-color,border-color,color,opacity,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                    active
                      ? 'border-white/[0.2] bg-[#1a1a1a]'
                      : 'border-white/[0.06] bg-white/[0.02] hover:border-white/[0.14] hover:bg-white/[0.04]',
                  )}
                >
                  <div className="flex items-center gap-2">
                    <StatusDot
                      status={s.status === 'running' ? 'up' : s.status === 'partial' ? 'warning' : 'unknown'}
                    />
                    <span className="truncate text-sm font-semibold text-[#ffffff]">{s.name}</span>
                    <span className="ml-auto shrink-0">
                      <EngineBadge engine={s.engine} />
                    </span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-[#8c8c8c]">
                    <span
                      className={classNames(
                        'whitespace-nowrap capitalize',
                        s.status === 'running'
                          ? 'text-[#7de0b0]'
                          : s.status === 'partial'
                            ? 'text-[#f0be67]'
                            : '',
                      )}
                    >
                      {s.status}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="whitespace-nowrap font-mono tnum">
                      {s.container_count && s.container_count > 0
                        ? `${s.running_count ?? 0}/${s.container_count} up`
                        : `${s.services_count} svc`}
                    </span>
                    {s.unhealthy_count ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="whitespace-nowrap text-[#f59ea0]">{s.unhealthy_count} unhealthy</span>
                      </>
                    ) : null}
                    {s.update_available ? (
                      <Badge tone="amber" className="ml-auto">Update</Badge>
                    ) : null}
                  </div>
                  {s.path && (
                    <p className="mt-1 truncate font-mono text-[11px] text-[#8c8c8c]" title={s.path}>
                      {middleTruncate(s.path, 34)}
                    </p>
                  )}
                </button>
              );
            })
          )}
        </div>
      </Card>

      {/* Editor */}
      {!editorOpen ? (
        <Card className="flex min-h-[420px] items-center justify-center p-6">
          <EmptyState
            icon={Layers}
            title="Visual Compose Stacks"
            action={
              <Button variant="primary" icon={Plus} onClick={startCreate}>
                New Stack
              </Button>
            }
            className="border-0 bg-transparent"
          />
        </Card>
      ) : (
        <Card className="min-w-0 p-5">
          {/* Editor header */}
          <div className="flex flex-col gap-3">
            <div className="min-w-0">
              {creating ? (
                <div className="max-w-sm">
                  <label className="label" htmlFor="stack-new-name">
                    New stack name
                  </label>
                  <input
                    id="stack-new-name"
                    className="input mono"
                    placeholder="media-stack"
                    value={draftName}
                    onChange={(e) => {
                      setDraftName(e.target.value);
                      setSaveError(null);
                    }}
                    disabled={busy}
                  />
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="truncate text-lg font-semibold text-white">{selectedStack?.name}</h2>
                    {selectedStack && (
                      <Badge tone={stackStatusTone(selectedStack.status)} dot>
                        <span className="capitalize">{selectedStack.status}</span>
                      </Badge>
                    )}
                    {selectedStack && <EngineBadge engine={draftEngine} />}
                  </div>
                  <p className="mt-1 truncate font-mono text-[11px] text-[#8c8c8c]" title={selectedStack?.path}>
                    {selectedStack?.path}
                  </p>
                </>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {!creating && selectedStack && (
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={Play}
                      loading={stackActionBusy === 'start'}
                      disabled={busy || deleting || Boolean(stackActionBusy)}
                      onClick={() => void runStackAction(selectedStack, 'start')}
                    >
                      Start
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={RotateCw}
                      loading={stackActionBusy === 'restart'}
                      disabled={busy || deleting || Boolean(stackActionBusy)}
                      onClick={() => void runStackAction(selectedStack, 'restart')}
                    >
                      Restart
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={Square}
                      loading={stackActionBusy === 'stop'}
                      disabled={busy || deleting || Boolean(stackActionBusy)}
                      onClick={() => void runStackAction(selectedStack, 'stop')}
                    >
                      Stop
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={Download}
                      loading={stackActionBusy === 'pull'}
                      disabled={busy || deleting || Boolean(stackActionBusy)}
                      onClick={() => void runStackAction(selectedStack, 'pull')}
                    >
                      Pull
                    </Button>
                  </>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {!creating && selectedStack && (
                  <Button
                    variant="danger"
                    size="sm"
                    icon={Trash2}
                    loading={deleting}
                    disabled={busy || Boolean(stackActionBusy)}
                    onClick={() => void deleteStack(selectedStack)}
                  >
                    Delete
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  icon={Save}
                  loading={savingMode === 'save'}
                  disabled={busy || deleting}
                  onClick={() => void saveStack(false)}
                >
                  Save
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  icon={Rocket}
                  loading={savingMode === 'deploy'}
                  disabled={busy || deleting}
                  onClick={() => void saveStack(true)}
                >
                  {creating ? 'Save & Deploy' : 'Save & Redeploy'}
                </Button>
              </div>
            </div>
          </div>

          {/* Target controls */}
          <div className="mt-4 grid gap-3 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3.5 sm:grid-cols-2">
            <Field label="Engine" htmlFor="stack-engine">
              <select
                id="stack-engine"
                className="input h-9"
                value={draftEngine}
                onChange={(e) => setDraftEngine(e.target.value === 'docker' ? 'docker' : 'podman')}
                disabled={busy}
              >
                <option value="podman">Podman</option>
                <option value="docker">Docker</option>
              </select>
            </Field>
            {creating ? (
              <Field
                label="Owner (Podman)"
                htmlFor="stack-owner"
                hint={draftEngine === 'podman' ? 'root = rootful · user = rootless' : undefined}
              >
                <input
                  id="stack-owner"
                  className="input mono h-8"
                  list="stack-owner-list"
                  value={draftEngine === 'podman' ? draftOwner : 'root'}
                  onChange={(e) => setDraftOwner(e.target.value)}
                  disabled={busy || draftEngine !== 'podman'}
                  placeholder="root"
                />
                <datalist id="stack-owner-list">
                  {ownerOptions.map((o) => (
                    <option key={o} value={o} />
                  ))}
                </datalist>
              </Field>
            ) : (
              <Field label="Owner" hint="Fixed at creation">
                <input
                  className="input mono h-9 text-xs text-[#b3b3b3]"
                  value={selectedStack?.owner || 'root'}
                  disabled
                  aria-readonly="true"
                />
              </Field>
            )}
          </div>

          {actionOutput && (
            <div className={classNames('mt-3 border p-3', actionOutput.ok ? 'border-white/[0.1] bg-[#000000]' : 'border-white/[0.14] bg-[#e5484d]/[0.06]')}>
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]">
                <span className="inline-flex items-center gap-1.5 font-mono text-white">
                  <Terminal className="size-3 text-[#8c8c8c]" /> {actionOutput.title}
                </span>
                <button type="button" onClick={() => setActionOutput(null)} className="text-[#8c8c8c] hover:text-white" aria-label="Close output">
                  <X className="size-3.5" />
                </button>
              </div>
              <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-[#d4d4d4]">
                {actionOutput.output}
              </pre>
            </div>
          )}

          {/* Mode switch */}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
            <Tabs<'visual' | 'yaml' | 'env'>
              tabs={[
                { id: 'visual', label: 'Visual Form', icon: Layers },
                { id: 'yaml', label: 'compose.yaml', icon: FileCode2 },
                ...(!creating && selectedStack ? [{ id: 'env' as const, label: '.env' }] : []),
              ]}
              active={editorMode}
              onChange={switchMode}
            />
            <span className="text-[11px] text-[#8c8c8c]">
              {editorMode === 'visual'
                ? 'Edits regenerate compose.yaml live'
                : editorMode === 'env'
                  ? 'Passed automatically via --env-file (mode 0600)'
                  : 'Switching back to Visual Form parses your YAML'}
            </span>
          </div>

          {composeError && (
            <Notice tone="rose" className="mt-3">
              {composeError}
            </Notice>
          )}

          {/* Editor body */}
          <div className="mt-3">
            {editorMode === 'env' ? (
              <div className="space-y-2.5">
                {envRedacted && (
                  <Notice tone="amber">
                    .env values are redacted for viewer accounts.
                  </Notice>
                )}
                <textarea
                  className="input code-panel min-h-[260px] w-full resize-y p-4 text-xs leading-5"
                  spellCheck={false}
                  value={envText}
                  placeholder={'# KEY=VALUE\nTZ=UTC\n'}
                  onChange={(e) => setEnvText(e.target.value)}
                  disabled={envRedacted || envSaving}
                  aria-label=".env editor"
                />
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-[#8c8c8c]">
                    {selectedStack?.has_env_file ? '.env exists on disk' : 'No .env file yet — save to create'}
                  </span>
                  {!envRedacted && (
                    <Button size="sm" variant="primary" icon={Save} loading={envSaving} onClick={() => void saveEnvFile()}>
                      Save .env
                    </Button>
                  )}
                </div>
              </div>
            ) : editorMode === 'yaml' ? (
              <div>
                <textarea
                  className="input code-panel min-h-[460px] w-full resize-y p-4 text-xs leading-5"
                  style={{ tabSize: 2 }}
                  spellCheck={false}
                  value={composeText}
                  onChange={(e) => {
                    setComposeText(e.target.value);
                    setSaveError(null);
                    setComposeError(null);
                  }}
                  aria-label="compose.yaml editor"
                  disabled={busy}
                />
                <div className="mt-1.5 flex items-center justify-between text-[11px] text-[#8c8c8c]">
                  <span>compose.yaml</span>
                  <span className="font-mono">{composeText.split('\n').length} lines</span>
                </div>
              </div>
            ) : !visualModel ? (
              <Notice tone="amber">Could not parse into the visual form — edit compose.yaml directly</Notice>
            ) : (
              <div className="space-y-3">
                {Object.keys(visualModel.extra).length > 0 && (
                  <p className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-[11px] text-[#8c8c8c]">
                    Preserving top-level YAML keys:{' '}
                    <span className="font-mono text-[#b3b3b3]">{Object.keys(visualModel.extra).join(', ')}</span>
                  </p>
                )}

                {visualModel.services.length === 0 && (
                  <div className="rounded-xl border border-dashed border-white/10 px-4 py-8 text-center">
                    <p className="text-sm font-medium text-[#d4d4d4]">No services yet</p>
                  </div>
                )}

                {visualModel.services.map((svc, index) => (
                  <ServiceCard
                    key={svc.id}
                    svc={svc}
                    index={index}
                    disabled={busy}
                    onChange={(fn) => mutateService(svc.id, fn)}
                    onRemove={() => void removeService(svc)}
                  />
                ))}

                <Button variant="secondary" icon={Plus} onClick={addService} disabled={busy}>
                  Add Service
                </Button>
              </div>
            )}
          </div>

          {saveError && (
            <Notice tone="rose" className="mt-4">
              {saveError}
            </Notice>
          )}
        </Card>
      )}
    </div>
  );
}

function ServiceCard({
  svc,
  index,
  disabled,
  onChange,
  onRemove,
}: {
  svc: ComposeService;
  index: number;
  disabled: boolean;
  onChange: (fn: (svc: ComposeService) => ComposeService) => void;
  onRemove: () => void;
}) {
  const extraKeys = Object.keys(svc.extra ?? {});
  return (
    <div className="rounded-xl border border-white/[0.07] bg-[#0a0a0a] p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="flex size-6 items-center justify-center rounded-md border border-white/10 bg-white/[0.04] font-mono text-[11px] text-[#b3b3b3]">
            {String(index + 1).padStart(2, '0')}
          </span>
          <span className="text-xs font-medium text-[#ffffff]">{svc.name.trim() || 'unnamed service'}</span>
        </div>
        <IconButton
          label="Remove service"
          icon={Trash2}
          tone="danger"
          onClick={onRemove}
          disabled={disabled}
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className="label">Service name</label>
          <input
            className="input mono h-8 px-2.5 text-xs"
            value={svc.name}
            onChange={(e) => onChange((s) => ({ ...s, name: e.target.value }))}
            placeholder="app"
            disabled={disabled}
          />
        </div>
        <div>
          <label className="label">Image</label>
          <input
            className="input mono h-8 px-2.5 text-xs"
            value={svc.image}
            onChange={(e) => onChange((s) => ({ ...s, image: e.target.value }))}
            placeholder="nginx:alpine"
            disabled={disabled}
          />
        </div>
        <div>
          <label className="label">Container name (optional)</label>
          <input
            className="input mono h-8 px-2.5 text-xs"
            value={svc.container_name}
            onChange={(e) => onChange((s) => ({ ...s, container_name: e.target.value }))}
            placeholder="my-app"
            disabled={disabled}
          />
        </div>
        <div>
          <label className="label">Restart policy</label>
          <select
            className="input h-8 px-2.5 text-xs"
            value={svc.restart}
            onChange={(e) => onChange((s) => ({ ...s, restart: e.target.value }))}
            disabled={disabled}
          >
            <option value="">(not set)</option>
            <option value="unless-stopped">unless-stopped</option>
            <option value="always">always</option>
            <option value="on-failure">on-failure</option>
            <option value="no">no</option>
          </select>
        </div>
        <div className="sm:col-span-2">
          <label className="label">Command (optional)</label>
          <input
            className="input mono h-8 px-2.5 text-xs"
            value={svc.command}
            onChange={(e) => onChange((s) => ({ ...s, command: e.target.value }))}
            placeholder="e.g. --port 8080"
            disabled={disabled}
          />
        </div>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        {/* Ports */}
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-xs font-medium text-[#8c8c8c]">Ports</span>
            <Button
              size="xs"
              variant="ghost"
              icon={Plus}
              disabled={disabled}
              onClick={() => onChange((s) => ({ ...s, ports: [...s.ports, ''] }))}
            >
              Add
            </Button>
          </div>
          {svc.ports.length === 0 ? (
            <p className="text-[11px] text-[#8c8c8c]">No ports published</p>
          ) : (
            <div className="space-y-1.5">
              {svc.ports.map((p, i) => (
                <div key={i} className="flex items-center gap-1">
                  <input
                    className="input mono h-8 min-w-0 flex-1 px-2 text-xs"
                    value={p}
                    placeholder="8080:80/tcp"
                    onChange={(e) =>
                      onChange((s) => ({
                        ...s,
                        ports: s.ports.map((v, idx) => (idx === i ? e.target.value : v)),
                      }))
                    }
                    disabled={disabled}
                  />
                  <IconButton
                    label="Remove port"
                    icon={X}
                    tone="danger"
                    disabled={disabled}
                    onClick={() => onChange((s) => ({ ...s, ports: s.ports.filter((_, idx) => idx !== i) }))}
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Volumes */}
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-xs font-medium text-[#8c8c8c]">Volumes</span>
            <Button
              size="xs"
              variant="ghost"
              icon={Plus}
              disabled={disabled}
              onClick={() => onChange((s) => ({ ...s, volumes: [...s.volumes, ''] }))}
            >
              Add
            </Button>
          </div>
          {svc.volumes.length === 0 ? (
            <p className="text-[11px] text-[#8c8c8c]">No volumes mounted</p>
          ) : (
            <div className="space-y-1.5">
              {svc.volumes.map((v, i) => (
                <div key={i} className="flex items-center gap-1">
                  <input
                    className="input mono h-8 min-w-0 flex-1 px-2 text-xs"
                    value={v}
                    placeholder="/host/path:/container/path"
                    onChange={(e) =>
                      onChange((s) => ({
                        ...s,
                        volumes: s.volumes.map((val, idx) => (idx === i ? e.target.value : val)),
                      }))
                    }
                    disabled={disabled}
                  />
                  <IconButton
                    label="Remove volume"
                    icon={X}
                    tone="danger"
                    disabled={disabled}
                    onClick={() =>
                      onChange((s) => ({ ...s, volumes: s.volumes.filter((_, idx) => idx !== i) }))
                    }
                  />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Environment */}
      <div className="mt-4">
        <div className="mb-1.5 flex items-center justify-between">
          <span className="text-xs font-medium text-[#8c8c8c]">Environment</span>
          <Button
            size="xs"
            variant="ghost"
            icon={Plus}
            disabled={disabled}
            onClick={() => onChange((s) => ({ ...s, env: [...s.env, { key: '', value: '' }] }))}
          >
            Add
          </Button>
        </div>
        {svc.env.length === 0 ? (
          <p className="text-[11px] text-[#8c8c8c]">No environment variables</p>
        ) : (
          <div className="space-y-1.5">
            {svc.env.map((row, i) => (
              <div key={i} className="flex items-center gap-1.5">
                <input
                  className="input mono h-8 min-w-0 flex-1 px-2 text-xs"
                  value={row.key}
                  placeholder="KEY"
                  onChange={(e) =>
                    onChange((s) => ({
                      ...s,
                      env: s.env.map((r, idx) => (idx === i ? { ...r, key: e.target.value } : r)),
                    }))
                  }
                  disabled={disabled}
                />
                <span className="text-[#8c8c8c]">=</span>
                <input
                  className="input mono h-8 min-w-0 flex-[1.5] px-2 text-xs"
                  value={row.value}
                  placeholder="value"
                  onChange={(e) =>
                    onChange((s) => ({
                      ...s,
                      env: s.env.map((r, idx) => (idx === i ? { ...r, value: e.target.value } : r)),
                    }))
                  }
                  disabled={disabled}
                />
                <IconButton
                  label="Remove variable"
                  icon={X}
                  tone="danger"
                  disabled={disabled}
                  onClick={() => onChange((s) => ({ ...s, env: s.env.filter((_, idx) => idx !== i) }))}
                />
              </div>
            ))}
          </div>
        )}
      </div>

      {extraKeys.length > 0 && (
        <p className="mt-3 text-[11px] text-[#8c8c8c]">
          Preserving {extraKeys.length} additional key{extraKeys.length === 1 ? '' : 's'} from YAML:{' '}
          <span className="font-mono text-[#8c8c8c]">{extraKeys.join(', ')}</span>
        </p>
      )}
    </div>
  );
}

/* ================================================================== */
/* Podman Pods tab                                                     */
/* ================================================================== */

const POD_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const POD_PORT_RE =
  /^(\d{1,3}(?:\.\d{1,3}){3}:)?\d{1,5}(?:-\d{1,5})?:\d{1,5}(?:-\d{1,5})?(?:\/(?:tcp|udp|sctp))?$/i;
const POD_PORT_SINGLE_RE = /^\d{1,5}(?:\/(?:tcp|udp|sctp))?$/i;

const POD_ACTION_LABELS: Record<PodAction, string> = {
  start: 'started',
  stop: 'stopped',
  restart: 'restarted',
  remove: 'removed',
};

function isValidPodPort(value: string): boolean {
  return POD_PORT_RE.test(value) || POD_PORT_SINGLE_RE.test(value);
}

function podStatusOf(pod: PodInfo): string {
  return String(pod.state || pod.status || 'unknown').trim() || 'unknown';
}

function isPodRunning(pod: PodInfo): boolean {
  return podStatusOf(pod).toLowerCase() === 'running';
}

function podStatusTone(status: string): BadgeTone {
  const s = status.toLowerCase();
  if (s === 'running') return 'emerald';
  if (s === 'paused') return 'amber';
  if (s === 'created') return 'cyan';
  if (s === 'degraded' || s === 'error' || s === 'dead') return 'rose';
  return 'zinc';
}

function normalizePodPorts(pod: PodInfo): string[] {
  const raw = (
    Array.isArray(pod.ports) ? pod.ports : Array.isArray(pod.published_ports) ? pod.published_ports : []
  ) as unknown[];
  return raw
    .map((p) => {
      if (typeof p === 'string') return p;
      if (p && typeof p === 'object') {
        const rec = p as Record<string, unknown>;
        const host = rec.host ?? rec.host_port ?? rec.published ?? '';
        const container = rec.container ?? rec.container_port ?? rec.target ?? '';
        const proto =
          typeof rec.proto === 'string' ? rec.proto : typeof rec.protocol === 'string' ? rec.protocol : '';
        const ip = typeof rec.host_ip === 'string' && rec.host_ip ? `${rec.host_ip}:` : '';
        const base = host && container ? `${ip}${host}:${container}` : `${host || container}`;
        return proto && proto.toLowerCase() !== 'tcp' ? `${base}/${proto}` : base;
      }
      return String(p ?? '');
    })
    .filter(Boolean);
}

interface PodMember {
  name: string;
  state?: string;
  id?: string;
}

function podMembers(pod: PodInfo): PodMember[] {
  const raw: unknown = pod.containers ?? pod.members ?? pod.member_containers ?? [];
  if (!Array.isArray(raw)) return [];
  return raw
    .map((m): PodMember | null => {
      if (typeof m === 'string') return { name: m };
      if (m && typeof m === 'object') {
        const rec = m as Record<string, unknown>;
        const name =
          typeof rec.name === 'string' && rec.name
            ? rec.name
            : typeof rec.id === 'string'
              ? shortId(rec.id, 12)
              : 'unknown';
        return {
          name,
          state:
            typeof rec.state === 'string'
              ? rec.state
              : typeof rec.status === 'string'
                ? rec.status
                : undefined,
          id: typeof rec.id === 'string' ? rec.id : undefined,
        };
      }
      return m == null ? null : { name: String(m) };
    })
    .filter((m): m is PodMember => m !== null && Boolean(m.name))
    // The infra container belongs to the pod itself, not to the workload.
    .filter((m) => !(pod.infra_id && m.id && m.id === pod.infra_id));
}

function podLabelEntries(pod: PodInfo): [string, string][] {
  const raw: unknown = pod.labels ?? {};
  if (Array.isArray(raw)) {
    const out: [string, string][] = [];
    for (const entry of raw) {
      if (typeof entry === 'string') {
        const idx = entry.indexOf('=');
        out.push(idx >= 0 ? [entry.slice(0, idx), entry.slice(idx + 1)] : [entry, '']);
      } else if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        if (typeof rec.key === 'string' && rec.key) out.push([rec.key, String(rec.value ?? '')]);
      }
    }
    return out;
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>).map(
      ([k, v]) => [k, v == null ? '' : String(v)] as [string, string],
    );
  }
  return [];
}

interface LabelRow {
  key: string;
  value: string;
}

function labelsToRecord(rows: LabelRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key) out[key] = row.value.trim();
  }
  return out;
}

function PodPortsEditor({
  ports,
  onChange,
  disabled,
  hint,
}: {
  ports: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  hint?: string;
}) {
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-xs font-medium text-[#8c8c8c]">Published ports</span>
        <Button
          size="xs"
          variant="ghost"
          icon={Plus}
          disabled={disabled}
          onClick={() => onChange([...ports, ''])}
        >
          Add
        </Button>
      </div>
      {ports.length === 0 ? (
        <p className="text-[11px] text-[#8c8c8c]">No published ports</p>
      ) : (
        <div className="space-y-1.5">
          {ports.map((port, i) => (
            <div key={i} className="flex items-center gap-1">
              <input
                className="input mono h-8 min-w-0 flex-1 px-2 text-xs"
                value={port}
                placeholder="8080:80"
                onChange={(e) => onChange(ports.map((v, idx) => (idx === i ? e.target.value : v)))}
                disabled={disabled}
                spellCheck={false}
                aria-label={`Published port ${i + 1}`}
              />
              <IconButton
                label="Remove port"
                icon={X}
                tone="danger"
                disabled={disabled}
                onClick={() => onChange(ports.filter((_, idx) => idx !== i))}
              />
            </div>
          ))}
        </div>
      )}
      <p className="mt-1.5 text-[11px] text-[#8c8c8c]">
        {hint ?? 'Format: host:container, e.g. 8080:80 or 8443:443/udp.'}
      </p>
    </div>
  );
}

function PodLabelsEditor({
  labels,
  onChange,
  disabled,
}: {
  labels: LabelRow[];
  onChange: (next: LabelRow[]) => void;
  disabled?: boolean;
}) {
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-xs font-medium text-[#8c8c8c]">Labels</span>
        <Button
          size="xs"
          variant="ghost"
          icon={Plus}
          disabled={disabled}
          onClick={() => onChange([...labels, { key: '', value: '' }])}
        >
          Add
        </Button>
      </div>
      {labels.length === 0 ? (
        <p className="text-[11px] text-[#8c8c8c]">No labels</p>
      ) : (
        <div className="space-y-1.5">
          {labels.map((row, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <input
                className="input mono h-8 min-w-0 flex-1 px-2 text-xs"
                value={row.key}
                placeholder="key"
                onChange={(e) =>
                  onChange(labels.map((r, idx) => (idx === i ? { ...r, key: e.target.value } : r)))
                }
                disabled={disabled}
                spellCheck={false}
                aria-label={`Label key ${i + 1}`}
              />
              <span className="text-[#8c8c8c]">=</span>
              <input
                className="input mono h-8 min-w-0 flex-[1.5] px-2 text-xs"
                value={row.value}
                placeholder="value"
                onChange={(e) =>
                  onChange(labels.map((r, idx) => (idx === i ? { ...r, value: e.target.value } : r)))
                }
                disabled={disabled}
                spellCheck={false}
                aria-label={`Label value ${i + 1}`}
              />
              <IconButton
                label="Remove label"
                icon={X}
                tone="danger"
                disabled={disabled}
                onClick={() => onChange(labels.filter((_, idx) => idx !== i))}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function PodMemberChips({ pod }: { pod: PodInfo }) {
  const members = podMembers(pod);
  if (members.length === 0) return <span className="text-xs text-[#8c8c8c]">No member containers</span>;
  const shown = members.slice(0, 3);
  const rest = members.length - shown.length;
  return (
    <div
      className="flex flex-wrap gap-1"
      title={members.map((m) => (m.state ? `${m.name} (${m.state})` : m.name)).join('\n')}
    >
      {shown.map((m, i) => (
        <span
          key={`${m.name}-${i}`}
          className="inline-flex max-w-full items-center gap-1.5 truncate rounded border border-white/10 bg-[#000000] px-1.5 py-0.5 font-mono text-[11px] text-[#d4d4d4]"
        >
          <StatusDot
            status={m.state?.toLowerCase() === 'running' ? 'up' : 'unknown'}
          />
          <span className="truncate">{m.name}</span>
          {m.state && <span className="text-[#8c8c8c]">{m.state}</span>}
        </span>
      ))}
      {rest > 0 && (
        <span className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[11px] text-[#b3b3b3]">
          +{rest}
        </span>
      )}
    </div>
  );
}

function PodLabelChips({ pod }: { pod: PodInfo }) {
  const entries = podLabelEntries(pod);
  if (entries.length === 0) return <span className="text-xs text-[#8c8c8c]">—</span>;
  const shown = entries.slice(0, 2);
  const rest = entries.length - shown.length;
  return (
    <div className="flex flex-wrap gap-1" title={entries.map(([k, v]) => `${k}=${v}`).join('\n')}>
      {shown.map(([k, v]) => (
        <span
          key={k}
          className="max-w-full truncate rounded border border-white/10 bg-[#000000] px-1.5 py-0.5 font-mono text-[11px] text-[#b3b3b3]"
        >
          {k}={v}
        </span>
      ))}
      {rest > 0 && (
        <span className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[11px] text-[#b3b3b3]">
          +{rest}
        </span>
      )}
    </div>
  );
}

function PodBadges({ pod }: { pod: PodInfo }) {
  const ports = normalizePodPorts(pod);
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      <span title={pod.runtime_id}>
        <Badge tone="zinc" className="font-mono">
          <User className="size-2.5" />
          {pod.owner || 'root'}
        </Badge>
      </span>
      {ports.map((p) => (
        <span
          key={p}
          className="rounded border border-white/[0.08] bg-[#000000] px-1.5 py-0.5 font-mono text-[11px] text-[#d4d4d4]"
        >
          {p}
        </span>
      ))}
    </div>
  );
}

function PodActionButtons({
  pod,
  busy,
  onAction,
  onEdit,
}: {
  pod: PodInfo;
  busy: boolean;
  onAction: (pod: PodInfo, action: PodAction) => void;
  onEdit: (pod: PodInfo) => void;
}) {
  if (busy) {
    return (
      <span className="flex size-8 items-center justify-center">
        <Spinner className="size-4" />
      </span>
    );
  }
  const running = isPodRunning(pod);
  return (
    <div className="flex items-center justify-end gap-0.5">
      {running ? (
        <>
          <IconButton label="Restart pod" icon={RotateCw} onClick={() => onAction(pod, 'restart')} />
          <IconButton label="Stop pod" icon={Square} tone="danger" onClick={() => onAction(pod, 'stop')} />
        </>
      ) : (
        <IconButton label="Start pod" icon={Play} tone="success" onClick={() => onAction(pod, 'start')} />
      )}
      <IconButton label="Edit pod" icon={Pencil} onClick={() => onEdit(pod)} />
      <IconButton label="Remove pod" icon={Trash2} tone="danger" onClick={() => onAction(pod, 'remove')} />
    </div>
  );
}

function PodsTab({ runtimes }: { runtimes: RuntimeInfo[] | null }) {
  const toast = useToast();
  const confirm = useConfirm();

  const [pods, setPods] = useState<PodInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [createOpen, setCreateOpen] = useState(false);
  const [editingPod, setEditingPod] = useState<PodInfo | null>(null);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api<{ pods: PodInfo[] }>('/api/pods');
      setPods(res.pods ?? []);
      setError(null);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = () => {
    setRefreshing(true);
    void load(true);
  };

  const keyOf = (p: PodInfo) => `${p.runtime_id}:${p.name}`;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (pods ?? []).filter((pod) => {
      if (!q) return true;
      const haystack = [
        pod.name,
        pod.status,
        pod.state ?? '',
        pod.owner,
        pod.runtime_id,
        pod.id ?? '',
        ...podMembers(pod).map((m) => m.name),
        ...normalizePodPorts(pod),
        ...podLabelEntries(pod).map(([k, v]) => `${k}=${v}`),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [pods, query]);

  const doAction = async (pod: PodInfo, action: PodAction) => {
    if (action === 'remove') {
      const ok = await confirm({
        title: `Remove pod "${pod.name}"?`,
        description:
          'This removes the pod together with its member containers. Images and volumes are left untouched.',
        confirmLabel: 'Remove Pod',
        danger: true,
      });
      if (!ok) return;
    }
    const key = keyOf(pod);
    setBusy((prev) => ({ ...prev, [key]: true }));
    try {
      await api(`/api/pods/${encodeURIComponent(pod.runtime_id)}/${encodeURIComponent(pod.name)}/${action}`, {
        method: 'POST',
      });
      toast.success(`Pod "${pod.name}" ${POD_ACTION_LABELS[action]}`, `${pod.owner || 'root'} · ${pod.runtime_id}`);
      await load(true);
    } catch (err) {
      toast.error(`Could not ${action} pod "${pod.name}"`, getErrorMessage(err));
      await load(true);
    } finally {
      setBusy((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  return (
    <div className="space-y-4">
      <Card className="p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#8c8c8c]" />
            <input
              className="input h-8 pl-8 text-xs"
              placeholder="Search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search pods"
            />
          </div>
          <span className="font-mono text-[11px] text-[#8c8c8c] tnum">
            {filtered.length} of {pods?.length ?? 0} pods
          </span>
          <IconButton label="Reload pods" icon={RefreshCw} loading={refreshing} onClick={refresh} />
          <Button variant="primary" size="sm" icon={Plus} onClick={() => setCreateOpen(true)}>
            Create Pod
          </Button>
        </div>
      </Card>

      {error && !pods && (
        <Notice
          tone="rose"
          action={
            <Button size="sm" variant="secondary" icon={RefreshCw} onClick={refresh}>
              Retry
            </Button>
          }
        >
          Could not load pods: {error}
        </Notice>
      )}

      {loading && !pods ? (
        <Card className="space-y-3 p-5">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </Card>
      ) : !pods || pods.length === 0 ? (
        <EmptyState
          icon={Container}
          title="No Podman pods found"
          action={
            <Button variant="primary" size="sm" icon={Plus} onClick={() => setCreateOpen(true)}>
              Create Pod
            </Button>
          }
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={Search}
          title="No pods match your search"
          action={
            <Button variant="secondary" size="sm" icon={X} onClick={() => setQuery('')}>
              Clear search
            </Button>
          }
        />
      ) : (
        <>
          <Card className="hidden overflow-hidden md:block">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1020px] text-left text-sm">
                <thead>
                  <tr className="border-b border-white/[0.07] bg-white/[0.02] text-xs text-[#8c8c8c]">
                    <th className="px-4 py-2.5 font-semibold">Pod</th>
                    <th className="px-3 py-2.5 font-semibold">Status</th>
                    <th className="px-3 py-2.5 font-semibold">Member containers</th>
                    <th className="px-3 py-2.5 font-semibold">Labels</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {filtered.map((pod) => {
                    const status = podStatusOf(pod);
                    return (
                      <tr key={keyOf(pod)} className="transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-white/[0.025]">
                        <td className="max-w-[260px] px-4 py-3 align-top">
                          <span className="truncate font-semibold text-[#ffffff]">{pod.name}</span>
                          <PodBadges pod={pod} />
                          {pod.id && (
                            <p className="mt-1 font-mono text-[11px] text-[#8c8c8c]" title={pod.id}>
                              {shortId(pod.id, 12)}
                            </p>
                          )}
                        </td>
                        <td className="px-3 py-3 align-top">
                          <Badge tone={podStatusTone(status)} dot>
                            <span className="capitalize">{status}</span>
                          </Badge>
                          {pod.status && pod.status !== status && (
                            <p className="mt-1 truncate text-[11px] text-[#8c8c8c]">{pod.status}</p>
                          )}
                        </td>
                        <td className="max-w-[260px] px-3 py-3 align-top">
                          <PodMemberChips pod={pod} />
                        </td>
                        <td className="max-w-[220px] px-3 py-3 align-top">
                          <PodLabelChips pod={pod} />
                        </td>
                        <td className="px-3 py-3 align-top">
                          <PodActionButtons
                            pod={pod}
                            busy={Boolean(busy[keyOf(pod)])}
                            onAction={(p, a) => void doAction(p, a)}
                            onEdit={setEditingPod}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>

          <div className="space-y-3 md:hidden">
            {filtered.map((pod) => {
              const status = podStatusOf(pod);
              return (
                <Card key={keyOf(pod)} className="p-3 sm:p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="truncate text-sm font-semibold text-[#ffffff]">{pod.name}</span>
                      <PodBadges pod={pod} />
                    </div>
                    <Badge tone={podStatusTone(status)} dot>
                      <span className="capitalize">{status}</span>
                    </Badge>
                  </div>
                  <div className="mt-3 space-y-2.5">
                    <div>
                      <p className="mb-1 text-xs font-medium text-[#8c8c8c]">
                        Member containers
                      </p>
                      <PodMemberChips pod={pod} />
                    </div>
                    {podLabelEntries(pod).length > 0 && (
                      <div>
                        <p className="mb-1 text-xs font-medium text-[#8c8c8c]">Labels</p>
                        <PodLabelChips pod={pod} />
                      </div>
                    )}
                  </div>
                  <div className="mt-3 flex items-center justify-end gap-1 border-t border-white/[0.06] pt-2.5">
                    <PodActionButtons
                      pod={pod}
                      busy={Boolean(busy[keyOf(pod)])}
                      onAction={(p, a) => void doAction(p, a)}
                      onEdit={setEditingPod}
                    />
                  </div>
                </Card>
              );
            })}
          </div>
        </>
      )}

      {createOpen && (
        <CreatePodModal
          runtimes={runtimes}
          onClose={() => setCreateOpen(false)}
          onCreated={() => {
            setCreateOpen(false);
            void load(true);
          }}
        />
      )}

      {editingPod && (
        <EditPodModal
          key={keyOf(editingPod)}
          pod={editingPod}
          onClose={() => setEditingPod(null)}
          onSaved={() => {
            setEditingPod(null);
            void load(true);
          }}
        />
      )}
    </div>
  );
}

function CreatePodModal({
  runtimes,
  onClose,
  onCreated,
}: {
  runtimes: RuntimeInfo[] | null;
  onClose: () => void;
  onCreated: () => void;
}) {
  const toast = useToast();
  const podmanRuntimes = (runtimes ?? []).filter((r) => r.engine === 'podman');
  const [runtimeId, setRuntimeId] = useState<string>(
    () => (podmanRuntimes.find((r) => r.available) ?? podmanRuntimes[0])?.id ?? '',
  );
  const [name, setName] = useState('');
  const [ports, setPorts] = useState<string[]>(['']);
  const [labels, setLabels] = useState<LabelRow[]>([{ key: '', value: '' }]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const cleanName = name.trim();
    if (!runtimeId) {
      setError('No Podman runtime available');
      return;
    }
    if (!cleanName || !POD_NAME_RE.test(cleanName)) {
      setError('Letters, numbers, dots, dashes and underscores — must start with a letter or number');
      return;
    }
    const cleanPorts = ports.map((p) => p.trim()).filter(Boolean);
    const badPort = cleanPorts.find((p) => !isValidPodPort(p));
    if (badPort) {
      setError(`"${badPort}" is not a valid published port. Use host:container, e.g. 8080:80.`);
      return;
    }
    setSaving(true);
    try {
      await api('/api/pods', {
        method: 'POST',
        body: { runtime_id: runtimeId, name: cleanName, ports: cleanPorts, labels: labelsToRecord(labels) },
      });
      toast.success(`Pod "${cleanName}" created`);
      onCreated();
    } catch (err) {
      const msg = getErrorMessage(err);
      setError(msg);
      toast.error('Could not create pod', msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      icon={Container}
      title="Create Pod"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="pod-create-form" loading={saving}>
            Create Pod
          </Button>
        </>
      }
    >
      <form id="pod-create-form" onSubmit={onSubmit} className="space-y-4">
        <Field label="Podman runtime" htmlFor="pod-create-runtime" hint="Rootful or rootless socket">
          {podmanRuntimes.length === 0 ? (
            <Notice tone="amber">No Podman runtime detected</Notice>
          ) : (
            <select
              id="pod-create-runtime"
              className="input h-9"
              value={runtimeId}
              onChange={(e) => setRuntimeId(e.target.value)}
              disabled={saving}
            >
              {podmanRuntimes.map((r) => (
                <option key={r.id} value={r.id} disabled={!r.available}>
                  {r.scope === 'rootless' ? `Rootless Podman · ${r.owner}` : 'Rootful Podman'}
                  {r.available ? '' : ' (unavailable)'}
                </option>
              ))}
            </select>
          )}
        </Field>

        <Field label="Pod name" htmlFor="pod-create-name">
          <input
            id="pod-create-name"
            className="input mono"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            placeholder="media-pod"
            autoFocus
            disabled={saving}
            spellCheck={false}
          />
        </Field>

        <PodPortsEditor ports={ports} onChange={setPorts} disabled={saving} />
        <PodLabelsEditor labels={labels} onChange={setLabels} disabled={saving} />

        {error && <Notice tone="rose">{error}</Notice>}
      </form>
    </Modal>
  );
}

function EditPodModal({
  pod,
  onClose,
  onSaved,
}: {
  pod: PodInfo;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [name, setName] = useState(pod.name);
  const [ports, setPorts] = useState<string[]>(() => {
    const current = normalizePodPorts(pod);
    return current.length > 0 ? current : [''];
  });
  const [labels, setLabels] = useState<LabelRow[]>(() => {
    const entries = podLabelEntries(pod);
    return entries.length > 0 ? entries.map(([key, value]) => ({ key, value })) : [{ key: '', value: '' }];
  });
  // The pod list does not include published ports, so only send them when the
  // user actually changed the rows — otherwise the backend keeps the current ones.
  const [portsTouched, setPortsTouched] = useState(false);
  const [force, setForce] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const cleanName = name.trim();
    if (!cleanName || !POD_NAME_RE.test(cleanName)) {
      setError('Letters, numbers, dots, dashes and underscores — must start with a letter or number');
      return;
    }
    const cleanPorts = ports.map((p) => p.trim()).filter(Boolean);
    const badPort = cleanPorts.find((p) => !isValidPodPort(p));
    if (badPort) {
      setError(`"${badPort}" is not a valid published port. Use host:container, e.g. 8080:80.`);
      return;
    }
    setSaving(true);
    try {
      await api(`/api/pods/${encodeURIComponent(pod.runtime_id)}/${encodeURIComponent(pod.name)}`, {
        method: 'PUT',
        body: {
          new_name: cleanName,
          ...(portsTouched ? { ports: cleanPorts } : {}),
          labels: labelsToRecord(labels),
          force,
        },
      });
      toast.success(`Pod "${cleanName}" updated`);
      onSaved();
    } catch (err) {
      const msg = getErrorMessage(err);
      setError(msg);
      toast.error('Could not update pod', msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      icon={Pencil}
      title="Edit Pod"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="pod-edit-form" loading={saving}>
            Save Changes
          </Button>
        </>
      }
    >
      <form id="pod-edit-form" onSubmit={onSubmit} className="space-y-4">
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-white/[0.06] bg-[#0a0a0a] px-3 py-2 text-[11px] text-[#b3b3b3]">
          <EngineBadge engine="podman" />
          <span className="inline-flex items-center gap-1 font-mono">
            <User className="size-3 text-[#8c8c8c]" />
            {pod.owner || 'root'}
          </span>
          <span className="font-mono text-[#8c8c8c]">{pod.runtime_id}</span>
          <Badge tone={podStatusTone(podStatusOf(pod))} dot>
            <span className="capitalize">{podStatusOf(pod)}</span>
          </Badge>
        </div>

        <Field label="Pod name" htmlFor="pod-edit-name" hint="Leave unchanged to keep the current name">
          <input
            id="pod-edit-name"
            className="input mono"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            placeholder="media-pod"
            autoFocus
            disabled={saving}
            spellCheck={false}
          />
        </Field>

        <PodPortsEditor
          ports={ports}
          onChange={(next) => {
            setPorts(next);
            setPortsTouched(true);
          }}
          disabled={saving}
          hint="Leave unchanged to keep current ports"
        />
        <PodLabelsEditor labels={labels} onChange={setLabels} disabled={saving} />

        <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3">
          <input
            type="checkbox"
            className="mt-0.5 size-4"
            checked={force}
            onChange={(e) => setForce(e.target.checked)}
            disabled={saving}
          />
          <span>
            <span className="block text-sm font-semibold text-[#ffffff]">Force recreate</span>
            <span className="mt-0.5 block text-xs text-[#8c8c8c]">
              Required with member containers — recreates pod and containers
            </span>
          </span>
        </label>

        {error && <Notice tone="rose">{error}</Notice>}
      </form>
    </Modal>
  );
}

