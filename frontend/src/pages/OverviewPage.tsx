import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  ChevronDown,
  ExternalLink,
  Globe,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { api, getErrorMessage } from '../lib/api';
import { useInterval } from '../lib/ws';
import {
  APP_VERSION,
  classNames,
  formatBytes,
  formatPct,
  formatRate,
  pctTone,
  toPercent,
} from '../lib/format';
import { formatUptimePct, isContainerRunning } from '../lib/container';
import type {
  Bookmark,
  ContainerInfo,
  HardwareSpecs,
  HistoryPoint,
  HistoryRange,
  SystemSnapshot,
  UpdatesResponse,
} from '../types';
import { useTelemetry } from '../contexts/TelemetryContext';
import { useStatus } from '../contexts/StatusContext';
import { LineChart, Meter } from '../components/charts';
import {
  Badge,
  Button,
  buttonClasses,
  Card,
  EmptyState,
  IconButton,
  Notice,
  PageHeader,
  SectionTitle,
  Skeleton,
  StatusDot,
  Tabs,
} from '../components/ui';
import { TailscaleIcon } from '../components/BrandIcons';
import { BookmarkModal } from '../components/BookmarkModal';
import { useConfirm } from '../components/Confirm';
import { useToast } from '../components/Toast';

interface NetAggregate {
  rx: number;
  tx: number;
  rxTotal: number;
  txTotal: number;
  names: string[];
}

function aggregateNetworks(snapshot: SystemSnapshot): NetAggregate {
  const out: NetAggregate = { rx: 0, tx: 0, rxTotal: 0, txTotal: 0, names: [] };
  for (const n of snapshot.networks ?? []) {
    out.rx += n.rx_bytes_sec || 0;
    out.tx += n.tx_bytes_sec || 0;
    out.rxTotal += n.rx_total || 0;
    out.txTotal += n.tx_total || 0;
    if (n.name) out.names.push(n.name);
  }
  return out;
}

const TONE_METER: Record<'emerald' | 'amber' | 'rose', 'emerald' | 'amber' | 'rose'> = {
  emerald: 'emerald',
  amber: 'amber',
  rose: 'rose',
};

const RANGES: HistoryRange[] = ['1h', '24h', '7d'];

export function OverviewPage() {
  const { snapshot, refresh: refreshTelemetry } = useTelemetry();
  const { showTailscale, tailscale, activeAlerts, alerts } = useStatus();
  const confirm = useConfirm();
  const toast = useToast();

  /* ----------------------------- history ----------------------------- */
  const [range, setRange] = useState<HistoryRange>('1h');
  // On phones only one history chart fits usefully at a time; desktop shows both.
  const [historyTab, setHistoryTab] = useState<'cpu' | 'net'>('cpu');
  const [points, setPoints] = useState<HistoryPoint[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const lastLiveTs = useRef<number | null>(null);

  const loadHistory = useCallback(async (r: HistoryRange) => {
    setHistoryLoading(true);
    try {
      const res = await api<{ points: HistoryPoint[] }>(`/api/metrics/history?range=${r}`);
      setPoints(res.points ?? []);
      setHistoryError(null);
    } catch (err) {
      setHistoryError(getErrorMessage(err));
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    setPoints([]);
    lastLiveTs.current = null;
    void loadHistory(range);
  }, [range, loadHistory]);

  useEffect(() => {
    if (!snapshot || range !== '1h') return;
    if (lastLiveTs.current === snapshot.timestamp) return;
    lastLiveTs.current = snapshot.timestamp;
    const memPct =
      snapshot.mem_total_bytes > 0 ? (snapshot.mem_used_bytes / snapshot.mem_total_bytes) * 100 : 0;
    const net = aggregateNetworks(snapshot);
    const point: HistoryPoint = {
      timestamp: snapshot.timestamp,
      cpu_pct: snapshot.cpu_usage_pct,
      mem_pct: memPct,
      net_rx: net.rx,
      net_tx: net.tx,
    };
    setPoints((prev) => {
      if (prev.length > 0 && prev[prev.length - 1].timestamp >= point.timestamp) return prev;
      return [...prev, point].slice(-1800);
    });
  }, [snapshot, range]);

  /* --------------------------- quick stats --------------------------- */
  const [containers, setContainers] = useState<ContainerInfo[] | null>(null);
  const [updates, setUpdates] = useState<UpdatesResponse | null>(null);

  const loadQuick = useCallback(async () => {
    const [cRes, uRes] = await Promise.allSettled([
      api<{ containers: ContainerInfo[] }>('/api/containers'),
      api<UpdatesResponse>('/api/updates'),
    ]);
    if (cRes.status === 'fulfilled') setContainers(cRes.value.containers ?? []);
    if (uRes.status === 'fulfilled') setUpdates(uRes.value);
  }, []);

  useEffect(() => {
    void loadQuick();
  }, [loadQuick]);
  useInterval(() => {
    void loadQuick();
  }, 20000);

  /* ----------------------------- hardware ---------------------------- */
  const [hardware, setHardware] = useState<HardwareSpecs | null>(null);
  const [hardwareError, setHardwareError] = useState<string | null>(null);
  const [hardwareOpen, setHardwareOpen] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('dsd.overview.hardware.collapsed') !== '1';
    } catch {
      return true;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem('dsd.overview.hardware.collapsed', hardwareOpen ? '0' : '1');
    } catch {
      // ignore
    }
  }, [hardwareOpen]);

  const loadHardware = useCallback(async () => {
    try {
      const res = await api<HardwareSpecs>('/api/system/hardware');
      setHardware(res);
      setHardwareError(null);
    } catch (err) {
      setHardwareError(getErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    void loadHardware();
  }, [loadHardware]);

  /* ---------------------------- bookmarks ---------------------------- */
  const [bookmarks, setBookmarks] = useState<Bookmark[] | null>(null);
  const [bookmarksLoading, setBookmarksLoading] = useState(true);
  const [bookmarksError, setBookmarksError] = useState<string | null>(null);
  const [bookmarkCategory, setBookmarkCategory] = useState('All');
  const [bookmarkModalOpen, setBookmarkModalOpen] = useState(false);
  const [editingBookmark, setEditingBookmark] = useState<Bookmark | null>(null);

  const loadBookmarks = useCallback(async (silent = false) => {
    if (!silent) setBookmarksLoading(true);
    try {
      const res = await api<{ bookmarks: Bookmark[] } | Bookmark[]>('/api/bookmarks');
      const list = Array.isArray(res) ? res : res.bookmarks ?? [];
      setBookmarks(list);
      setBookmarksError(null);
    } catch (err) {
      setBookmarksError(getErrorMessage(err));
      if (!silent) setBookmarks(null);
    } finally {
      if (!silent) setBookmarksLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBookmarks();
  }, [loadBookmarks]);
  useInterval(() => {
    void loadBookmarks(true);
  }, 20000);

  const deleteBookmark = async (bm: Bookmark) => {
    const ok = await confirm({
      title: `Delete "${bm.name}"?`,
      description: 'This removes the bookmark and stops its health checks.',
      confirmLabel: 'Delete Bookmark',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/bookmarks/${bm.id}`, { method: 'DELETE' });
      toast.success('Bookmark deleted', bm.name);
      await loadBookmarks(true);
    } catch (err) {
      toast.error('Could not delete bookmark', getErrorMessage(err));
    }
  };

  const [refreshing, setRefreshing] = useState(false);
  const refreshAll = async () => {
    setRefreshing(true);
    await Promise.allSettled([
      refreshTelemetry(),
      loadHistory(range),
      loadQuick(),
      loadBookmarks(true),
    ]);
    setRefreshing(false);
  };

  /* ----------------------------- derived ----------------------------- */
  const net = useMemo<NetAggregate>(() => {
    if (!snapshot) return { rx: 0, tx: 0, rxTotal: 0, txTotal: 0, names: [] };
    return aggregateNetworks(snapshot);
  }, [snapshot]);

  const cpuPct =
    snapshot && Number.isFinite(snapshot.cpu_usage_pct)
      ? Math.max(0, Math.min(100, snapshot.cpu_usage_pct))
      : 0;
  const hasCpu = Boolean(snapshot && Number.isFinite(snapshot.cpu_usage_pct));
  const memPct = snapshot ? toPercent(snapshot.mem_used_bytes, snapshot.mem_total_bytes) : 0;
  const disks = snapshot?.disks ?? [];
  const primaryDisk = disks.find((d) => d.mount === '/') ?? disks[0];
  const primaryDiskPct = primaryDisk ? toPercent(primaryDisk.used_bytes, primaryDisk.total_bytes) : 0;

  const cpuSeries = useMemo(() => points.map((p) => p.cpu_pct), [points]);
  const memSeries = useMemo(() => points.map((p) => p.mem_pct), [points]);
  const rxSeries = useMemo(() => points.map((p) => p.net_rx), [points]);
  const txSeries = useMemo(() => points.map((p) => p.net_tx), [points]);
  const timestamps = useMemo(() => points.map((p) => p.timestamp), [points]);

  const formatChartTime = useCallback(
    (ts: number) => {
      const d = new Date(ts >= 1e12 ? ts : ts * 1000);
      if (range === '7d') return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    },
    [range],
  );

  const running = (containers ?? []).filter((c) => isContainerRunning(c.state));
  const dockerRunning = running.filter((c) => c.engine === 'docker').length;
  const podmanRunning = running.filter((c) => c.engine === 'podman').length;
  const pendingUpdates = (updates?.containers ?? []).filter((c) => c.update_available).length;
  const hostPending = updates?.host_packages?.pending_count ?? 0;
  const onlinePeers = tailscale?.peers?.filter((p) => p.online).length ?? 0;
  const totalPeers = tailscale?.peers?.length ?? 0;

  const bookmarkCategories = useMemo(() => {
    const set = new Set<string>();
    for (const b of bookmarks ?? []) if (b.category) set.add(b.category);
    return Array.from(set).sort();
  }, [bookmarks]);
  const activeCategory = bookmarkCategories.includes(bookmarkCategory) ? bookmarkCategory : 'All';
  const visibleBookmarks = useMemo(() => {
    const list = bookmarks ?? [];
    if (activeCategory === 'All') return list;
    return list.filter((b) => b.category === activeCategory);
  }, [bookmarks, activeCategory]);

  const notInstalled = tailscale ? !tailscale.installed || tailscale.backend_state === 'NotInstalled' : false;
  const showTailscaleBanner = showTailscale && Boolean(tailscale && (notInstalled || tailscale.backend_state !== 'Running'));

  const openAddBookmark = () => {
    setEditingBookmark(null);
    setBookmarkModalOpen(true);
  };

  return (
    <div className="space-y-4 sm:space-y-6">
      <PageHeader
        title="Overview"
        actions={
          <Button variant="secondary" icon={RefreshCw} loading={refreshing} onClick={() => void refreshAll()}>
            Refresh
          </Button>
        }
      />

      {/* Tailscale onboarding banner */}
      {showTailscaleBanner && tailscale && (
        <section className="card p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <TailscaleIcon className="size-6 shrink-0 text-[#d4d4d4]" />
              <h2 className="text-base font-semibold text-white">
                {notInstalled
                  ? 'Tailscale not installed'
                  : tailscale.backend_state === 'NeedsLogin'
                    ? 'Sign in to Tailscale'
                    : 'Tailscale not connected'}
              </h2>
              <Badge tone="amber" dot>
                {notInstalled ? 'Not installed' : tailscale.backend_state === 'NeedsLogin' ? 'Needs login' : 'Stopped'}
              </Badge>
            </div>
            <Link to="/tailscale" className={buttonClasses('primary', 'md')}>
              {notInstalled ? 'Install Tailscale' : 'Open Tailscale setup'}
              <ArrowRight className="size-4" />
            </Link>
          </div>
        </section>
      )}

      {/* Live metric cards */}
      <section aria-label="Live system metrics" className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        {/* CPU */}
        <Card className="flex flex-col p-3.5 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[#8c8c8c]">CPU</span>
            {snapshot && (
              <span className="mono text-xs text-[#8c8c8c]">
                {snapshot.cpu_cores?.length ?? 0} cores
              </span>
            )}
          </div>
          <div className="mt-3 flex items-baseline gap-1">
            {hasCpu ? (
              <>
                <span className="mono text-xl font-semibold leading-none sm:text-[28px] text-[#ffffff]">{cpuPct.toFixed(1)}</span>
                <span className="text-sm text-[#8c8c8c]">%</span>
              </>
            ) : (
              <Skeleton className="h-7 w-20" />
            )}
          </div>
          <p className="mt-2 truncate font-mono text-xs text-[#8c8c8c] max-sm:text-[11px]" title="1 / 5 / 15 minute load average">
            {snapshot && snapshot.load_avg?.length ? (
              <>
                <span className="max-sm:hidden">Load </span>
                {snapshot.load_avg.slice(0, 3).map((n) => n.toFixed(2)).join(' · ')}
              </>
            ) : (
              'Load —'
            )}
          </p>
          <div className="mt-auto pt-4">
            <Meter value={cpuPct} color={TONE_METER[pctTone(cpuPct)]} />
          </div>
        </Card>

        {/* Memory */}
        <Card className="flex flex-col p-3.5 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[#8c8c8c]">Memory</span>
            {snapshot && (
              <span className="mono text-xs text-[#8c8c8c]">{formatPct(memPct, 0)}</span>
            )}
          </div>
          <div className="mt-3 flex items-baseline gap-1.5">
            {snapshot && snapshot.mem_total_bytes > 0 ? (
              <>
                <span className="mono text-xl font-semibold leading-none sm:text-[28px] text-[#ffffff]">
                  {formatBytes(snapshot.mem_used_bytes, 1)}
                </span>
                <span className="min-w-0 truncate text-xs text-[#8c8c8c] max-sm:text-[11px]">/ {formatBytes(snapshot.mem_total_bytes, 1)}</span>
              </>
            ) : (
              <Skeleton className="h-7 w-28" />
            )}
          </div>
          <p className="mt-2 truncate font-mono text-xs text-[#8c8c8c] max-sm:text-[11px]">
            {snapshot
              ? snapshot.swap_total_bytes > 0
                ? `Swap ${formatBytes(snapshot.swap_used_bytes)} / ${formatBytes(snapshot.swap_total_bytes)}`
                : 'No swap configured'
              : '—'}
          </p>
          <div className="mt-auto pt-4">
            <Meter value={memPct} color={TONE_METER[pctTone(memPct)]} />
          </div>
        </Card>

        {/* Storage */}
        <Card className="flex flex-col p-3.5 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[#8c8c8c]">Storage</span>
            {primaryDisk && <span className="mono text-xs text-[#8c8c8c]">{primaryDisk.fs}</span>}
          </div>
          <div className="mt-3 flex items-baseline gap-1.5">
            {snapshot ? (
              primaryDisk ? (
                <>
                  <span className="mono text-xl font-semibold leading-none sm:text-[28px] text-[#ffffff]">
                    {primaryDiskPct.toFixed(0)}
                  </span>
                  <span className="text-sm text-[#8c8c8c]">%</span>
                  <span className="ml-1 min-w-0 truncate font-mono text-xs text-[#8c8c8c] max-sm:text-[11px]">
                    {formatBytes(primaryDisk.used_bytes)} / {formatBytes(primaryDisk.total_bytes)}
                  </span>
                </>
              ) : (
                <span className="text-sm text-[#8c8c8c]">No disks reported</span>
              )
            ) : (
              <Skeleton className="h-7 w-24" />
            )}
          </div>
          <p className="mt-2 truncate font-mono text-xs text-[#8c8c8c]">
            {primaryDisk ? `${primaryDisk.mount} · ${primaryDisk.name}` : '—'}
          </p>
          <div className="mt-auto pt-4">
            <Meter value={primaryDiskPct} color={TONE_METER[pctTone(primaryDiskPct)]} />
          </div>
        </Card>

        {/* Network */}
        <Card className="flex flex-col p-3.5 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[#8c8c8c]">Network</span>
            {snapshot && (
              <span className="mono max-w-[120px] truncate text-xs text-[#8c8c8c]">
                {net.names.join(', ') || 'no iface'}
              </span>
            )}
          </div>
          {snapshot ? (
            <>
              <div className="mt-3 flex items-baseline justify-between gap-2">
                <span className="mono whitespace-nowrap text-xl font-semibold leading-none sm:text-2xl text-[#ffffff]">
                  {formatRate(net.rx)}
                </span>
                <span className="text-xs text-[#8c8c8c]">RX</span>
              </div>
              <p className="mt-2 truncate font-mono text-xs text-[#8c8c8c]">
                TX {formatRate(net.tx)}
              </p>
              <div className="mt-auto flex items-center justify-between gap-2 border-t border-white/[0.06] pt-3 font-mono text-xs text-[#8c8c8c]">
                <span className="truncate">↓ {formatBytes(net.rxTotal)}</span>
                <span className="truncate">↑ {formatBytes(net.txTotal)}</span>
              </div>
            </>
          ) : (
            <div className="mt-3 space-y-2">
              <Skeleton className="h-7 w-28" />
              <Skeleton className="h-4 w-20" />
            </div>
          )}
        </Card>
      </section>

      {/* Hardware (collapsible) */}
      <Card className="p-3.5 sm:p-5">
        <button
          type="button"
          onClick={() => setHardwareOpen((v) => !v)}
          aria-expanded={hardwareOpen}
          className="flex w-full items-center justify-between gap-3 text-left"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <h2 className="text-sm font-semibold text-[#ffffff]">Hardware</h2>
            {!hardwareOpen && hardware && (
              <span className="truncate font-mono text-xs text-[#8c8c8c]">
                {[
                  hardware.cpu_model,
                  formatBytes(hardware.memory_total_bytes),
                  hardware.os_name,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
          </div>
          <ChevronDown
            className={classNames(
              'size-4 shrink-0 text-[#8c8c8c] transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]',
              hardwareOpen && 'rotate-180',
            )}
          />
        </button>

        <div className="collapsible-grid" data-open={hardwareOpen ? 'true' : 'false'}>
          <div className="collapsible-inner">
            <div className="pt-4">
              {!hardware && !hardwareError ? (
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <Skeleton key={i} className="h-12 w-full" />
                  ))}
                </div>
              ) : hardwareError && !hardware ? (
                <Notice tone="rose">
                  Could not load hardware details: {hardwareError}
                </Notice>
              ) : hardware ? (
                <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
                  <HardwareRow label="Processor">
                    <p className="text-sm font-semibold text-[#ffffff]">
                      {hardware.cpu_model || '—'}
                    </p>
                    <p className="mt-0.5 text-xs text-[#8c8c8c] tnum">
                      {[
                        hardware.cpu_arch || null,
                        `${hardware.physical_cores}c / ${hardware.logical_cores}t`,
                        formatClock(hardware.cpu_mhz),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </HardwareRow>

                  <HardwareRow label="Memory">
                    <p className="mono text-sm font-semibold text-[#ffffff]">{formatBytes(hardware.memory_total_bytes)}</p>
                    <p className="mt-0.5 text-xs text-[#8c8c8c] tnum">
                      {[
                        hardware.memory_type || null,
                        hardware.memory_speed_mts ? `${hardware.memory_speed_mts} MT/s` : null,
                        hardware.swap_total_bytes > 0 ? `Swap ${formatBytes(hardware.swap_total_bytes)}` : 'No swap',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </HardwareRow>

                  <HardwareRow label="System">
                    <p className="text-sm font-semibold text-[#ffffff]">
                      {[hardware.board_vendor, hardware.board_name].filter(Boolean).join(' ') || '—'}
                    </p>
                    {hardware.bios_version && (
                      <p className="mt-0.5 text-xs text-[#8c8c8c]">BIOS {hardware.bios_version}</p>
                    )}
                  </HardwareRow>

                  <HardwareRow label="Operating system">
                    <p className="text-sm font-semibold text-[#ffffff]">{hardware.os_name || '—'}</p>
                    {hardware.kernel && (
                      <p className="mt-0.5 font-mono text-xs text-[#8c8c8c]">
                        {/^kernel\b/i.test(hardware.kernel) ? hardware.kernel : `Kernel ${hardware.kernel}`}
                      </p>
                    )}
                  </HardwareRow>

                  <HardwareRow label="Graphics">
                    {hardware.gpus?.length ? (
                      <ul className="space-y-1">
                        {hardware.gpus.map((gpu) => (
                          <li key={gpu} className="text-sm text-[#b3b3b3]">
                            {gpu}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-sm text-[#8c8c8c]">None reported</p>
                    )}
                  </HardwareRow>

                  <HardwareRow label="Storage">
                    {hardware.disks?.length ? (
                      <ul className="space-y-1">
                        {hardware.disks.map((disk) => (
                          <li key={`${disk.name}-${disk.model ?? ''}`} className="text-sm text-[#b3b3b3]">
                            <span className="font-medium text-[#ffffff]">{disk.model || disk.name}</span>
                            <span className="mt-0.5 block font-mono text-xs text-[#8c8c8c]">
                              {[formatBytes(disk.size_bytes), disk.kind || null, disk.model && disk.name ? disk.name : null]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-sm text-[#8c8c8c]">None reported</p>
                    )}
                  </HardwareRow>

                  <HardwareRow label="Network adapters">
                    {hardware.nics?.length ? (
                      <ul className="space-y-1">
                        {hardware.nics.map((nic) => (
                          <li key={nic.name} className="text-sm text-[#b3b3b3]">
                            <span className="font-medium text-[#ffffff]">{nic.name}</span>
                            <span className="mt-0.5 block font-mono text-xs text-[#8c8c8c]">
                              {[formatLinkSpeed(nic.speed_mbps), nic.mac || null, nic.state || null]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-sm text-[#8c8c8c]">None reported</p>
                    )}
                  </HardwareRow>
                </dl>
              ) : null}
            </div>
          </div>
        </div>
      </Card>

      {/* Quick stats strip */}
      <section
        aria-label="Quick stats"
        className={showTailscale ? 'grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4' : 'grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-3'}
      >
        <QuickStat
          to="/containers"
          label="Running containers"
          value={containers ? String(running.length) : '—'}
          hint={
            containers
              ? (() => {
                  const unhealthy = containers.filter((c) => c.health === 'unhealthy').length;
                  return unhealthy > 0
                    ? `Docker ${dockerRunning} · Podman ${podmanRunning} · ${unhealthy} unhealthy`
                    : `Docker ${dockerRunning} · Podman ${podmanRunning}`;
                })()
              : 'Loading'
          }
        />
        <QuickStat
          to="/updates"
          label="Pending updates"
          value={updates ? String(pendingUpdates) : '—'}
          hint={
            updates
              ? pendingUpdates > 0
                ? `${hostPending > 0 ? `${hostPending} host pkgs pending` : 'Container images behind'}`
                : hostPending > 0
                  ? `${hostPending} host pkgs pending`
                  : 'All up to date'
              : 'Loading'
          }
        />
        <QuickStat
          to="/alerts"
          label="Active alerts"
          value={String(activeAlerts)}
          hint={
            activeAlerts > 0
              ? `${alerts?.events?.length ?? activeAlerts} event${(alerts?.events?.length ?? activeAlerts) === 1 ? '' : 's'} recorded`
              : 'All systems clear'
          }
        />
        {showTailscale && (
          <QuickStat
            to="/tailscale"
            label="Tailnet peers"
            value={tailscale?.backend_state === 'Running' ? `${onlinePeers}/${totalPeers}` : '—'}
            hint={
              tailscale?.backend_state === 'Running'
                ? `${onlinePeers} online of ${totalPeers}`
                : notInstalled
                  ? 'Not installed'
                  : 'Not connected'
            }
          />
        )}
      </section>

      {/* History charts */}
      <Card className="p-3.5 sm:p-5">
        <SectionTitle
          title="Resource history"
          actions={
            <div className="flex items-center gap-2">
              <Tabs<HistoryRange>
                tabs={RANGES.map((r) => ({ id: r, label: r }))}
                active={range}
                onChange={setRange}
              />
              <IconButton
                label="Refresh history"
                icon={RefreshCw}
                loading={historyLoading}
                onClick={() => void loadHistory(range)}
              />
            </div>
          }
        />

        {historyError && (
          <Notice tone="rose" className="mt-4">
            Could not load history: {historyError}
          </Notice>
        )}

        <div className="mt-4 sm:hidden">
          <Tabs<'cpu' | 'net'>
            tabs={[
              { id: 'cpu', label: 'CPU & Memory' },
              { id: 'net', label: 'Network' },
            ]}
            active={historyTab}
            onChange={setHistoryTab}
            className="w-full [&>button]:flex-1"
          />
        </div>

        <div className="mt-5 grid gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className={classNames('min-w-0 rounded-lg border border-white/[0.08] bg-[#0a0a0a] p-3 sm:p-4', historyTab === 'net' && 'hidden sm:block')}>
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[#ffffff]">CPU &amp; Memory</h3>
              <span className="mono text-xs text-[#8c8c8c]">{points.length} samples</span>
            </div>
            {historyLoading && points.length === 0 ? (
              <Skeleton className="h-[280px] w-full" />
            ) : (
              <LineChart
                series={[
                  { name: 'CPU', color: '#2563eb', values: cpuSeries },
                  { name: 'Memory', color: '#8c8c8c', values: memSeries },
                ]}
                timestamps={timestamps}
                yMin={0}
                yMax={100}
                height={280}
                formatValue={(v) => `${v.toFixed(1)}%`}
                formatTick={(v) => `${v.toFixed(0)}%`}
                formatTime={formatChartTime}
                emptyTitle="No history collected yet"
              />
            )}
          </div>

          <div className={classNames('min-w-0 rounded-lg border border-white/[0.08] bg-[#0a0a0a] p-3 sm:p-4', historyTab === 'cpu' && 'hidden sm:block')}>
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[#ffffff]">Network</h3>
              <span className="mono text-xs text-[#8c8c8c]">RX / TX</span>
            </div>
            {historyLoading && points.length === 0 ? (
              <Skeleton className="h-[280px] w-full" />
            ) : (
              <LineChart
                series={[
                  { name: 'RX', color: '#2563eb', values: rxSeries },
                  { name: 'TX', color: '#8c8c8c', values: txSeries },
                ]}
                timestamps={timestamps}
                yMin={0}
                yMax="auto"
                height={280}
                formatValue={(v) => formatRate(v)}
                formatTick={(v) => formatBytes(v, 0) + '/s'}
                formatTime={formatChartTime}
                emptyTitle="No network samples yet"
              />
            )}
          </div>
        </div>
      </Card>

      {/* Bookmarks launcher */}
      <section aria-label="Service bookmarks">
        <Card className="p-3.5 sm:p-5">
          <SectionTitle
            title="Service launcher"
            actions={
              <>
                <IconButton
                  label="Refresh bookmarks"
                  icon={RefreshCw}
                  loading={bookmarksLoading && !bookmarks}
                  onClick={() => void loadBookmarks()}
                />
                <Button variant="primary" size="sm" icon={Plus} onClick={openAddBookmark}>
                  Add Bookmark
                </Button>
              </>
            }
          />

          {bookmarkCategories.length > 1 && (
            <div className="mt-4 flex flex-wrap gap-1.5">
              {['All', ...bookmarkCategories].map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setBookmarkCategory(cat)}
                  className={classNames(
                    'rounded-lg border px-3 py-1 text-xs font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                    activeCategory === cat
                      ? 'border-white/[0.14] bg-[#1a1a1a] text-[#ffffff]'
                      : 'border-white/[0.08] bg-transparent text-[#8c8c8c] hover:border-white/[0.14] hover:text-[#ffffff]',
                  )}
                >
                  {cat}
                </button>
              ))}
            </div>
          )}

          {bookmarksError && !bookmarks && (
            <Notice tone="rose" className="mt-4">
              Could not load bookmarks: {bookmarksError}
            </Notice>
          )}

          <div className="mt-5">
            {bookmarksLoading && !bookmarks ? (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                {Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className="h-36 w-full rounded-xl" />
                ))}
              </div>
            ) : visibleBookmarks.length === 0 ? (
              <EmptyState
                icon={Globe}
                title={bookmarks && bookmarks.length > 0 ? 'No bookmarks in this category' : 'No bookmarks yet'}
                action={
                  <Button variant="primary" size="sm" icon={Plus} onClick={openAddBookmark}>
                    Add your first bookmark
                  </Button>
                }
              />
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                {visibleBookmarks.map((bm) => {
                  const isUp = bm.status === 'up';
                  const isDown = bm.status === 'down';
                  return (
                    <div
                      key={bm.id}
                      className="card card-hover group relative flex flex-col p-4"
                    >
                      <a
                        href={bm.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex min-w-0 items-start gap-3 after:absolute after:inset-0 after:rounded-xl after:content-['']"
                        title={`Open ${bm.name}`}
                      >
                        <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-white/[0.08] bg-[#1a1a1a] text-[#b3b3b3]">
                          <BookmarkIconView icon={bm.icon} />
                        </div>
                        <div className="min-w-0 flex-1 pr-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-semibold text-[#ffffff] group-hover:text-white">
                              {bm.name}
                            </span>
                            <ExternalLink className="size-3.5 shrink-0 text-[#8c8c8c] opacity-0 transition-opacity duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:opacity-100" />
                          </div>
                          <p className="mt-0.5 truncate font-mono text-xs text-[#8c8c8c]" title={bm.url}>
                            {bm.url.replace(/^https?:\/\//, '')}
                          </p>
                        </div>
                      </a>

                      <div className="mt-3 flex items-center justify-between gap-2 text-xs">
                        <StatusDot
                          status={isUp ? 'up' : isDown ? 'down' : 'unknown'}
                          label={isUp ? 'Online' : isDown ? 'Offline' : 'Unknown'}
                        />
                        {bm.check_enabled ? (
                          <span className="mono text-[#8c8c8c]">
                            {bm.latency_ms !== null && bm.latency_ms !== undefined ? `${bm.latency_ms} ms` : '—'}
                          </span>
                        ) : (
                          <span className="text-[#8c8c8c]">Checks off</span>
                        )}
                      </div>

                      <div className="mt-3 flex items-center justify-between gap-2 border-t border-white/[0.06] pt-3">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate rounded-md border border-white/[0.08] bg-[#0a0a0a] px-1.5 py-0.5 text-[11px] font-medium text-[#b3b3b3]">
                            {bm.category || 'General'}
                          </span>
                          <span
                            className="mono truncate text-[11px] text-[#8c8c8c]"
                            title="24 hour uptime"
                          >
                            {formatUptimePct(bm.uptime_24h)} 24h
                          </span>
                        </div>
                        <div className="relative z-10 flex shrink-0 items-center gap-0.5 opacity-70 transition-opacity duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:opacity-100">
                          <IconButton
                            label={`Edit ${bm.name}`}
                            icon={Pencil}
                            onClick={() => {
                              setEditingBookmark(bm);
                              setBookmarkModalOpen(true);
                            }}
                            className="size-7"
                          />
                          <IconButton
                            label={`Delete ${bm.name}`}
                            icon={Trash2}
                            tone="danger"
                            onClick={() => void deleteBookmark(bm)}
                            className="size-7"
                          />
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Card>
      </section>

      <footer className="pb-2 text-[11px] text-[#8c8c8c]">
        DSD, v{APP_VERSION}
      </footer>

      {bookmarkModalOpen && (
        <BookmarkModal
          key={editingBookmark ? `edit-${editingBookmark.id}` : 'add'}
          open={bookmarkModalOpen}
          bookmark={editingBookmark}
          onClose={() => {
            setBookmarkModalOpen(false);
            setEditingBookmark(null);
          }}
          onSaved={() => void loadBookmarks(true)}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */

function formatClock(mhz: number | null | undefined): string | null {
  if (!mhz || mhz <= 0) return null;
  return mhz >= 1000 ? `${(mhz / 1000).toFixed(2)} GHz` : `${Math.round(mhz)} MHz`;
}

function formatLinkSpeed(mbps: number | null | undefined): string | null {
  if (mbps === null || mbps === undefined || mbps <= 0) return null;
  return mbps >= 1000 ? `${mbps % 1000 === 0 ? mbps / 1000 : (mbps / 1000).toFixed(1)} Gbps` : `${mbps} Mbps`;
}

function HardwareRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-[#8c8c8c]">{label}</dt>
      <dd className="mt-1 min-w-0">{children}</dd>
    </div>
  );
}

function QuickStat({
  to,
  label,
  value,
  hint,
}: {
  to: string;
  label: string;
  value: string;
  hint: string;
}) {
  return (
    <Link
      to={to}
      className="card card-hover group flex min-w-0 flex-col gap-1.5 p-3 sm:gap-2 sm:p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium text-[#8c8c8c]">{label}</p>
        <ArrowRight className="size-4 shrink-0 text-[#8c8c8c] transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:text-[#ffffff]" />
      </div>
      <span className="mono text-xl font-semibold leading-none text-[#ffffff] sm:text-2xl">{value}</span>
      <p className="truncate text-xs text-[#8c8c8c]">{hint}</p>
    </Link>
  );
}

function BookmarkIconView({ icon }: { icon: string }) {
  const trimmed = (icon ?? '').trim();
  if (trimmed && /^https?:\/\//i.test(trimmed)) {
    return (
      <img
        src={trimmed}
        alt=""
        className="size-6 rounded object-cover"
        onError={(e) => {
          e.currentTarget.style.display = 'none';
        }}
      />
    );
  }
  if (trimmed) {
    return <span className="text-lg leading-none">{trimmed.length <= 4 ? trimmed : trimmed.slice(0, 1).toUpperCase()}</span>;
  }
  return <Globe className="size-5" />;
}
