import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  Activity,
  Clock,
  Cloud,
  Cpu,
  KeyRound,
  Layers,
  MemoryStick,
  Monitor,
  Play,
  Power,
  RefreshCw,
  RotateCw,
  ScrollText,
  Search,
  Server,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { api, getErrorMessage } from '../lib/api';
import {
  classNames,
  formatBytes,
  formatNumber,
  formatUptime,
  pctTone,
  toPercent,
} from '../lib/format';
import type {
  ProxmoxGuest,
  ProxmoxNode,
  ProxmoxStatus,
  SystemdUnit,
} from '../types';
import { useAuth } from '../contexts/AuthContext';
import { stripAnsi } from '../components/LogsDrawer';
import {
  Badge,
  Button,
  Card,
  CopyButton,
  EmptyState,
  Field,
  IconButton,
  Modal,
  Notice,
  PageHeader,
  Skeleton,
  Spinner,
  StatusDot,
  Tabs,
  Toggle,
  type BadgeTone,
} from '../components/ui';
import { useConfirm } from '../components/Confirm';
import { useToast } from '../components/Toast';

type InfraTab = 'systemd' | 'proxmox';
type SystemdScope = 'system' | 'user';
type SystemdAction = 'start' | 'stop' | 'restart' | 'reload';

export function InfrastructurePage() {
  const [tab, setTab] = useState<InfraTab>('systemd');

  return (
    <div className="space-y-5">
      <PageHeader
        title="Infrastructure"
        actions={
          <Tabs<InfraTab>
            tabs={[
              { id: 'systemd', label: 'Systemd Units', icon: Server },
              { id: 'proxmox', label: 'Proxmox VE', icon: Cloud },
            ]}
            active={tab}
            onChange={setTab}
          />
        }
      />

      <div key={tab} className="animate-panel-in">
        {tab === 'systemd' ? <SystemdTab /> : <ProxmoxTab />}
      </div>
    </div>
  );
}

/* ================================================================== */
/* Systemd units                                                       */
/* ================================================================== */

function unitStateTone(unit: SystemdUnit): BadgeTone {
  const active = unit.active.toLowerCase();
  if (active === 'active') return 'emerald';
  if (active === 'failed') return 'rose';
  if (active === 'activating' || active === 'deactivating' || active === 'reloading' || active === 'maintenance') {
    return 'amber';
  }
  return 'zinc';
}

function unitDot(unit: SystemdUnit): 'up' | 'down' | 'warning' | 'unknown' {
  const active = unit.active.toLowerCase();
  if (active === 'active') return 'up';
  if (active === 'failed') return 'down';
  if (active === 'activating' || active === 'deactivating' || active === 'reloading') return 'warning';
  return 'unknown';
}

function SystemdTab() {
  const toast = useToast();
  const { user } = useAuth();
  const canOperate = user?.role === 'admin' || user?.role === 'operator';

  const [scope, setScope] = useState<SystemdScope>('system');
  const [linuxUser, setLinuxUser] = useState('');
  const [activeUser, setActiveUser] = useState('');
  const [units, setUnits] = useState<SystemdUnit[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [stateFilter, setStateFilter] = useState<'all' | 'active' | 'failed' | 'inactive'>('all');
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [logUnit, setLogUnit] = useState<SystemdUnit | null>(null);

  const load = useCallback(
    async (opts: { silent?: boolean; scopeArg?: SystemdScope; userArg?: string } = {}) => {
      const targetScope = opts.scopeArg ?? scope;
      const targetUser = (opts.userArg ?? activeUser).trim();
      if (targetScope === 'user' && !targetUser) {
        setUnits([]);
        setLoading(false);
        setRefreshing(false);
        return;
      }
      if (!opts.silent) setLoading(true);
      try {
        const params = new URLSearchParams({ scope: targetScope });
        if (targetScope === 'user') params.set('user', targetUser);
        const res = await api<{ units: SystemdUnit[] }>(`/api/systemd/units?${params.toString()}`);
        setUnits(res.units ?? []);
        setError(null);
      } catch (err) {
        setError(getErrorMessage(err));
        setUnits(null);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [scope, activeUser],
  );

  useEffect(() => {
    if (scope === 'system') {
      setActiveUser('');
      void load({ scopeArg: 'system', userArg: '' });
    } else if (activeUser) {
      void load({ scopeArg: 'user', userArg: activeUser });
    } else {
      setUnits(null);
      setLoading(false);
      setError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, activeUser]);

  const applyScope = (next: SystemdScope) => {
    setScope(next);
    setQuery('');
    setStateFilter('all');
  };

  const submitUser = (e: FormEvent) => {
    e.preventDefault();
    const clean = linuxUser.trim();
    if (!clean) return;
    if (clean === activeUser) {
      void load({ scopeArg: 'user', userArg: clean });
    } else {
      setLoading(true);
      setActiveUser(clean);
    }
  };

  const refresh = () => {
    setRefreshing(true);
    void load({ silent: true });
  };

  const doAction = async (unit: SystemdUnit, action: SystemdAction) => {
    const key = `${scope}:${activeUser}:${unit.name}`;
    setBusy((prev) => ({ ...prev, [key]: action }));
    try {
      const params = new URLSearchParams();
      if (scope === 'user') {
        params.set('scope', 'user');
        if (activeUser) params.set('user', activeUser);
      }
      const qs = params.toString();
      await api(
        `/api/systemd/units/${encodeURIComponent(unit.name)}/${action}${qs ? `?${qs}` : ''}`,
        { method: 'POST' },
      );
      const past: Record<SystemdAction, string> = {
        start: 'started',
        stop: 'stopped',
        restart: 'restarted',
        reload: 'reloaded',
      };
      toast.success(`${unit.name} ${past[action]}`, `${scope === 'user' ? `user ${activeUser}` : 'system'} scope`);
      await load({ silent: true });
    } catch (err) {
      toast.error(`Could not ${action} ${unit.name}`, getErrorMessage(err));
      await load({ silent: true });
    } finally {
      setBusy((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const counts = useMemo(() => {
    const list = units ?? [];
    return {
      total: list.length,
      active: list.filter((u) => u.active.toLowerCase() === 'active').length,
      failed: list.filter((u) => u.active.toLowerCase() === 'failed').length,
      inactive: list.filter((u) => !['active', 'failed'].includes(u.active.toLowerCase())).length,
    };
  }, [units]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (units ?? []).filter((u) => {
      const active = u.active.toLowerCase();
      if (stateFilter === 'active' && active !== 'active') return false;
      if (stateFilter === 'failed' && active !== 'failed') return false;
      if (stateFilter === 'inactive' && (active === 'active' || active === 'failed')) return false;
      if (q) {
        const hay = [u.name, u.description, u.load, u.active, u.sub].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [units, query, stateFilter]);

  const needsUser = scope === 'user' && !activeUser;

  return (
    <div className="space-y-4">
      <Card className="space-y-3 p-3.5">
        <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-white/10 bg-[#000000] p-0.5">
              {(
                [
                  { id: 'system', label: 'System units' },
                  { id: 'user', label: 'User units' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => applyScope(opt.id)}
                  className={classNames(
                    'rounded-md px-3 py-1.5 text-xs font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                    scope === opt.id ? 'bg-white/[0.1] text-white shadow-sm' : 'text-[#b3b3b3] hover:text-[#ffffff]',
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {scope === 'user' && (
              <form onSubmit={submitUser} className="flex items-center gap-1.5">
                <div className="relative">
                  <Terminal className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#8c8c8c]" />
                  <input
                    className="input mono h-8 w-40 pl-8 text-xs"
                    placeholder="Linux username"
                    value={linuxUser}
                    onChange={(e) => setLinuxUser(e.target.value)}
                    aria-label="Linux username for user systemd scope"
                  />
                </div>
                <Button type="submit" variant="secondary" size="sm" disabled={!linuxUser.trim()}>
                  Load units
                </Button>
              </form>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] flex-1 sm:flex-none">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#8c8c8c]" />
              <input
                className="input h-8 pl-8 text-xs"
                placeholder="Search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search systemd units"
              />
            </div>
            <select
              className="input h-8 w-auto text-xs"
              value={stateFilter}
              onChange={(e) => setStateFilter(e.target.value as 'all' | 'active' | 'failed' | 'inactive')}
              aria-label="Filter by state"
            >
              <option value="all">All states ({counts.total})</option>
              <option value="active">Active ({counts.active})</option>
              <option value="failed">Failed ({counts.failed})</option>
              <option value="inactive">Inactive ({counts.inactive})</option>
            </select>
            <IconButton
              label="Reload units"
              icon={RefreshCw}
              loading={refreshing}
              disabled={needsUser}
              onClick={refresh}
            />
          </div>
        </div>

      </Card>

      {needsUser ? (
        <EmptyState
          icon={Terminal}
          title="Pick a Linux user"
        />
      ) : error && !units ? (
        <Notice
          tone="rose"
          action={
            <Button size="sm" variant="secondary" icon={RefreshCw} onClick={() => void load()}>
              Retry
            </Button>
          }
        >
          Could not load systemd units: {error}
        </Notice>
      ) : loading && !units ? (
        <Card className="space-y-3 p-5">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-12 w-full" />
          ))}
        </Card>
      ) : !units || units.length === 0 ? (
        <EmptyState
          icon={Server}
          title={scope === 'system' ? 'No systemd units reported' : `No user units for ${activeUser}`}
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={Search}
          title="No units match your filters"
          action={
            <Button
              variant="secondary"
              size="sm"
              icon={X}
              onClick={() => {
                setQuery('');
                setStateFilter('all');
              }}
            >
              Clear filters
            </Button>
          }
        />
      ) : (
        <>
          {/* Desktop table */}
          <Card className="hidden overflow-hidden md:block">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[980px] text-left text-sm">
                <thead>
                  <tr className="border-b border-white/[0.07] bg-white/[0.02] text-xs text-[#8c8c8c]">
                    <th className="px-4 py-2.5 font-semibold">Unit</th>
                    <th className="px-3 py-2.5 font-semibold">Load</th>
                    <th className="px-3 py-2.5 font-semibold">State</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {filtered.map((unit) => {
                    const busyAction = busy[`${scope}:${activeUser}:${unit.name}`];
                    const isActive = unit.active.toLowerCase() === 'active';
                    return (
                      <tr key={`${scope}:${activeUser}:${unit.name}`} className="transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-white/[0.025]">
                        <td className="max-w-[420px] px-4 py-3">
                          <div className="flex items-start gap-2.5">
                            <StatusDot
                              status={unitDot(unit)}
                              className="mt-1.5"
                            />
                            <div className="min-w-0">
                              <p className="truncate font-mono text-xs font-medium text-[#ffffff]" title={unit.name}>
                                {unit.name}
                              </p>
                              <p className="mt-0.5 truncate text-[11px] text-[#8c8c8c]" title={unit.description}>
                                {unit.description || '—'}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-3 align-top">
                          <Badge tone="zinc" className="font-mono">
                            {unit.load || '—'}
                          </Badge>
                        </td>
                        <td className="px-3 py-3 align-top">
                          <Badge tone={unitStateTone(unit)} dot>
                            {unit.active}
                          </Badge>
                          <p className="mt-1 font-mono text-[11px] text-[#8c8c8c]">{unit.sub || '—'}</p>
                        </td>
                        <td className="px-3 py-3 align-top">
                          <div className="flex items-center justify-end gap-1">
                            {busyAction ? (
                              <span className="flex items-center gap-1.5 px-2 text-[11px] text-[#8c8c8c]">
                                <Spinner className="size-3.5" />
                                {busyAction}…
                              </span>
                            ) : (
                              <>
                                {isActive ? (
                                  <IconButton
                                    label="Stop unit"
                                    icon={Square}
                                    tone="danger"
                                    disabled={!canOperate}
                                    onClick={() => void doAction(unit, 'stop')}
                                  />
                                ) : (
                                  <IconButton
                                    label="Start unit"
                                    icon={Play}
                                    tone="success"
                                    disabled={!canOperate}
                                    onClick={() => void doAction(unit, 'start')}
                                  />
                                )}
                                <IconButton
                                  label="Restart unit"
                                  icon={RotateCw}
                                  disabled={!canOperate}
                                  onClick={() => void doAction(unit, 'restart')}
                                />
                                <IconButton
                                  label="Reload unit"
                                  icon={RefreshCw}
                                  disabled={!canOperate}
                                  onClick={() => void doAction(unit, 'reload')}
                                />
                                <IconButton
                                  label="View journal logs"
                                  icon={ScrollText}
                                  onClick={() => setLogUnit(unit)}
                                />
                              </>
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

          {/* Mobile cards */}
          <div className="space-y-2 md:hidden">
            {filtered.map((unit) => {
              const busyAction = busy[`${scope}:${activeUser}:${unit.name}`];
              const isActive = unit.active.toLowerCase() === 'active';
              return (
                <Card key={`${scope}:${activeUser}:${unit.name}`} className="p-3">
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <StatusDot status={unitDot(unit)} className="shrink-0" />
                        <p className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-[#ffffff]" title={unit.name}>
                          {unit.name}
                        </p>
                        <Badge tone={unitStateTone(unit)} className="shrink-0">
                          {unit.active}
                        </Badge>
                      </div>
                      <p className="mt-0.5 truncate text-[11px] text-[#8c8c8c]" title={unit.description}>
                        {unit.description || '—'}
                        <span className="font-mono text-[10px] text-[#6b6b6b]">
                          {' '}· load: {unit.load || '—'} · sub: {unit.sub || '—'}
                        </span>
                      </p>
                    </div>
                  </div>
                  <div className="mt-2 flex items-center justify-end gap-1 border-t border-white/[0.06] pt-2">
                    {busyAction ? (
                      <span className="flex items-center gap-1.5 text-[11px] text-[#8c8c8c]">
                        <Spinner className="size-3.5" />
                        {busyAction}…
                      </span>
                    ) : (
                      <>
                        {isActive ? (
                          <IconButton
                            label="Stop unit"
                            icon={Square}
                            tone="danger"
                            disabled={!canOperate}
                            onClick={() => void doAction(unit, 'stop')}
                          />
                        ) : (
                          <IconButton
                            label="Start unit"
                            icon={Play}
                            tone="success"
                            disabled={!canOperate}
                            onClick={() => void doAction(unit, 'start')}
                          />
                        )}
                        <IconButton
                          label="Restart unit"
                          icon={RotateCw}
                          disabled={!canOperate}
                          onClick={() => void doAction(unit, 'restart')}
                        />
                        <IconButton
                          label="Reload unit"
                          icon={RefreshCw}
                          disabled={!canOperate}
                          onClick={() => void doAction(unit, 'reload')}
                        />
                        <IconButton label="View journal logs" icon={ScrollText} onClick={() => setLogUnit(unit)} />
                      </>
                    )}
                  </div>
                </Card>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-[#8c8c8c]">
            <span>
              Showing <span className="font-mono text-[#b3b3b3] tnum">{filtered.length}</span> of{' '}
              <span className="font-mono text-[#b3b3b3] tnum">{counts.total}</span> units (
              {scope === 'user' ? `user ${activeUser}` : 'system scope'})
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Activity className="size-3.5 text-emerald-400" />
              {counts.active} active
              {counts.failed > 0 && (
                <>
                  <span className="text-zinc-700">·</span>
                  <span className="text-rose-300">{counts.failed} failed</span>
                </>
              )}
            </span>
          </div>
        </>
      )}

      {logUnit && (
        <UnitLogsModal
          unit={logUnit}
          scope={scope}
          user={activeUser}
          onClose={() => setLogUnit(null)}
        />
      )}
    </div>
  );
}

function UnitLogsModal({
  unit,
  scope,
  user,
  onClose,
}: {
  unit: SystemdUnit;
  scope: SystemdScope;
  user: string;
  onClose: () => void;
}) {
  const [lines, setLines] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ lines: '150' });
    if (scope === 'user') {
      params.set('scope', 'user');
      if (user) params.set('user', user);
    }
    api<{ lines: string[] }>(`/api/systemd/units/${encodeURIComponent(unit.name)}/logs?${params.toString()}`)
      .then((res) => {
        if (cancelled) return;
        const out = (res.lines ?? []).flatMap((raw) => {
          const cleaned = stripAnsi(String(raw)).replace(/\r/g, '');
          const parts = cleaned.split('\n');
          if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
          return parts;
        });
        setLines(out);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(getErrorMessage(err));
          setLines(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [unit.name, scope, user, reloadKey]);

  const displayed = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = lines ?? [];
    if (!q) return list;
    return list.filter((l) => l.toLowerCase().includes(q));
  }, [lines, search]);

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={ScrollText}
      title={`Journal · ${unit.name}`}
      footer={
        <>
          <CopyButton text={(lines ?? []).join('\n')} label="Copy logs" variant="secondary" size="md" />
          <IconButton
            tone="default"
            size="md"
            label="Refresh"
            icon={RefreshCw}
            loading={loading}
            onClick={() => setReloadKey((k) => k + 1)}
          />
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[180px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#8c8c8c]" />
            <input
              className="input h-8 pl-8 text-xs"
              placeholder="Filter"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Filter journal lines"
            />
          </div>
          <Badge tone="zinc" className="font-mono">
            {displayed.length}
            {search ? ` of ${lines?.length ?? 0}` : ''} lines
          </Badge>
          <Badge tone="zinc" className="font-mono">
            last 150
          </Badge>
        </div>

        {error ? (
          <Notice tone="rose">{error}</Notice>
        ) : loading && !lines ? (
          <div className="flex h-72 items-center justify-center gap-2 rounded-xl border border-white/[0.07] bg-[#000000] text-xs text-[#8c8c8c]">
            <Spinner /> Loading journal entries…
          </div>
        ) : displayed.length === 0 ? (
          <div className="flex h-72 items-center justify-center rounded-xl border border-dashed border-white/10 bg-white/[0.015] px-4 text-center text-xs text-[#8c8c8c]">
            {lines && lines.length === 0
              ? 'No journal entries were returned for this unit.'
              : `No lines match “${search}”.`}
          </div>
        ) : (
          <div className="h-[420px] overflow-auto rounded-xl border border-white/[0.07] bg-[#000000] px-4 py-3 font-mono text-xs leading-[1.65]">
            {displayed.map((line, i) => (
              <div
                key={i}
                className={classNames(
                  'whitespace-pre-wrap break-all',
                  /\b(error|fatal|panic|failed|failure)\b/i.test(line)
                    ? 'text-rose-300/90'
                    : /\b(warn|warning)\b/i.test(line)
                      ? 'text-amber-200/90'
                      : 'text-[#d4d4d4]',
                )}
              >
                {line}
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

/* ================================================================== */
/* Proxmox VE                                                          */
/* ================================================================== */

function ProxmoxTab() {
  const toast = useToast();
  const confirm = useConfirm();
  const { user } = useAuth();
  const canOperate = user?.role === 'admin' || user?.role === 'operator';

  const [status, setStatus] = useState<ProxmoxStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [guestBusy, setGuestBusy] = useState<Record<string, string>>({});

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api<ProxmoxStatus>('/api/proxmox/status');
      setStatus({
        configured: Boolean(res.configured),
        connected: Boolean(res.connected),
        nodes: res.nodes ?? [],
        guests: res.guests ?? [],
      });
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

  const doGuestAction = async (guest: ProxmoxGuest, action: 'start' | 'shutdown' | 'stop' | 'reboot') => {
    if (action === 'stop') {
      const ok = await confirm({
        title: `Force stop ${guest.name}?`,
        description: `This immediately cuts power to ${guest.kind === 'lxc' ? 'container' : 'VM'} ${guest.vmid} on node ${guest.node}. Unsaved data may be lost.`,
        confirmLabel: 'Force Stop',
        danger: true,
      });
      if (!ok) return;
    }
    const key = `${guest.node}:${guest.kind}:${guest.vmid}`;
    setGuestBusy((prev) => ({ ...prev, [key]: action }));
    try {
      await api(
        `/api/proxmox/guests/${encodeURIComponent(guest.node)}/${encodeURIComponent(guest.kind)}/${guest.vmid}/${action}`,
        { method: 'POST' },
      );
      const past: Record<typeof action, string> = {
        start: 'started',
        shutdown: 'shutdown requested',
        stop: 'force stopped',
        reboot: 'reboot requested',
      };
      toast.success(`${guest.name} ${past[action]}`, `${guest.kind.toUpperCase()} ${guest.vmid} · node ${guest.node}`);
      await load(true);
    } catch (err) {
      toast.error(`Could not ${action} ${guest.name}`, getErrorMessage(err));
      await load(true);
    } finally {
      setGuestBusy((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const guests = status?.guests ?? [];
  const nodes = status?.nodes ?? [];
  const runningGuests = guests.filter((g) => g.status?.toLowerCase() === 'running').length;

  return (
    <div className="space-y-4">
      {error && !status && (
        <Notice
          tone="rose"
          action={
            <Button size="sm" variant="secondary" icon={RefreshCw} onClick={() => void load()}>
              Retry
            </Button>
          }
        >
          Could not read Proxmox status: {error}
        </Notice>
      )}

      {loading && !status ? (
        <Card className="space-y-3 p-5">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-48 w-full" />
        </Card>
      ) : !status ? null : !status.configured || editing ? (
        <ProxmoxConfigForm
          configured={status.configured}
          connected={status.connected}
          onCancel={status.configured ? () => setEditing(false) : undefined}
          onSaved={async () => {
            setEditing(false);
            toast.success('Proxmox connection saved');
            await load();
          }}
        />
      ) : (
        <>
          {/* Connection banner */}
          <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="flex items-center gap-3.5">
              <div
                className={classNames(
                  'flex size-10 shrink-0 items-center justify-center rounded-xl border',
                  status.connected
                    ? 'border-white/[0.08] bg-white/[0.03] text-[#d4d4d4]'
                    : 'border-white/[0.08] bg-white/[0.03] text-[#d4d4d4]',
                )}
              >
                <Cloud className="size-5" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-medium text-white">Proxmox VE connection</h2>
                  <Badge tone={status.connected ? 'emerald' : 'amber'} dot>
                    {status.connected ? 'Connected' : 'Disconnected'}
                  </Badge>
                </div>
                <p className="mt-1 text-xs text-[#8c8c8c]">
                  {status.connected
                    ? `${nodes.length} node${nodes.length === 1 ? '' : 's'} · ${guests.length} guest${guests.length === 1 ? '' : 's'} (${runningGuests} running)`
                    : 'The saved API token could not reach the Proxmox API. Check the URL, token permissions and TLS settings.'}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <IconButton
                tone="default"
                size="sm"
                label="Refresh"
                icon={RefreshCw}
                loading={refreshing}
                onClick={refresh}
              />
              <Button variant="secondary" size="sm" icon={KeyRound} onClick={() => setEditing(true)}>
                Edit credentials
              </Button>
            </div>
          </Card>

          {!status.connected && (
            <Notice tone="amber">
              DSD could not authenticate against Proxmox. Edit the connection details and verify the API token has
              permissions on the cluster.
            </Notice>
          )}

          {/* Nodes */}
          <section aria-label="Proxmox nodes" className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-[#ffffff]">
                <Server className="size-4 text-emerald-300" />
                Cluster nodes
                <Badge tone="zinc">{nodes.length}</Badge>
              </h2>
            </div>
            {nodes.length === 0 ? (
              <div className="rounded-xl border border-dashed border-white/10 bg-white/[0.015] px-4 py-6 text-center text-xs text-[#8c8c8c]">
                No nodes were reported by the Proxmox API.
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {nodes.map((node, idx) => (
                  <NodeCard key={nodeName(node, idx)} node={node} />
                ))}
              </div>
            )}
          </section>

          {/* Guests */}
          <section aria-label="Proxmox guests" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-[#ffffff]">
                <Layers className="size-4 text-[#b3b3b3]" />
                Virtual machines & LXC containers
                <Badge tone="zinc">{guests.length}</Badge>
                <Badge tone={runningGuests > 0 ? 'emerald' : 'zinc'} dot>
                  {runningGuests} running
                </Badge>
              </h2>
            </div>

            {guests.length === 0 ? (
              <EmptyState
                icon={Monitor}
                title="No guests found"
              />
            ) : (
              <>
                {/* Desktop table */}
                <Card className="hidden overflow-hidden lg:block">
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[1000px] text-left text-sm">
                      <thead>
                        <tr className="border-b border-white/[0.07] bg-white/[0.02] text-xs text-[#8c8c8c]">
                          <th className="px-4 py-2.5 font-semibold">Guest</th>
                          <th className="px-3 py-2.5 font-semibold">Kind</th>
                          <th className="px-3 py-2.5 font-semibold">Node</th>
                          <th className="px-3 py-2.5 font-semibold">Status</th>
                          <th className="px-3 py-2.5 font-semibold">CPU</th>
                          <th className="px-3 py-2.5 font-semibold">Memory</th>
                          <th className="px-3 py-2.5 text-right font-semibold">Power</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/[0.05]">
                        {guests.map((g) => {
                          const key = `${g.node}:${g.kind}:${g.vmid}`;
                          const busyAction = guestBusy[key];
                          const running = g.status?.toLowerCase() === 'running';
                          const memPct = toPercent(g.mem, g.maxmem);
                          return (
                            <tr key={key} className="transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-white/[0.025]">
                              <td className="max-w-[260px] px-4 py-3">
                                <p className="truncate font-semibold text-[#ffffff]">{g.name}</p>
                                <p className="mt-0.5 font-mono text-[11px] text-[#8c8c8c]">VMID {g.vmid}</p>
                              </td>
                              <td className="px-3 py-3 align-top">
                                <Badge tone={g.kind === 'lxc' ? 'cyan' : 'violet'} className="">
                                  {g.kind === 'lxc' ? 'LXC' : 'QEMU'}
                                </Badge>
                              </td>
                              <td className="px-3 py-3 align-top font-mono text-xs text-[#d4d4d4]">{g.node}</td>
                              <td className="px-3 py-3 align-top">
                                <Badge tone={running ? 'emerald' : 'zinc'} dot>
                                  <span className="capitalize">{g.status || 'unknown'}</span>
                                </Badge>
                              </td>
                              <td className="px-3 py-3 align-top">
                                <PctBar pct={normalizeFraction(g.cpu) * 100} />
                              </td>
                              <td className="min-w-[150px] px-3 py-3 align-top">
                                <div className="flex items-center justify-between gap-2 text-[11px]">
                                  <span className="font-mono text-[#d4d4d4]">
                                    {formatBytes(g.mem)} / {formatBytes(g.maxmem)}
                                  </span>
                                  <span className={classNames('font-mono', toneText(pctTone(memPct)))}>
                                    {memPct.toFixed(0)}%
                                  </span>
                                </div>
                                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
                                  <div
                                    className={classNames('h-full rounded-full', toneBar(pctTone(memPct)))}
                                    style={{ width: `${memPct}%` }}
                                  />
                                </div>
                              </td>
                              <td className="px-3 py-3 align-top">
                                <div className="flex items-center justify-end gap-1">
                                  {busyAction ? (
                                    <span className="flex items-center gap-1.5 text-[11px] capitalize text-[#8c8c8c]">
                                      <Spinner className="size-3.5" />
                                      {busyAction}…
                                    </span>
                                  ) : (
                                    <GuestActions
                                      guest={g}
                                      disabled={!canOperate}
                                      onAction={(gg, a) => void doGuestAction(gg, a)}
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

                {/* Mobile cards */}
                <div className="space-y-3 lg:hidden">
                  {guests.map((g) => {
                    const key = `${g.node}:${g.kind}:${g.vmid}`;
                    const busyAction = guestBusy[key];
                    const running = g.status?.toLowerCase() === 'running';
                    const memPct = toPercent(g.mem, g.maxmem);
                    return (
                      <Card key={key} className="p-4">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold text-[#ffffff]">{g.name}</p>
                            <p className="mt-0.5 font-mono text-[11px] text-[#8c8c8c]">
                              {g.kind.toUpperCase()} · VMID {g.vmid} · {g.node}
                            </p>
                          </div>
                          <Badge tone={running ? 'emerald' : 'zinc'} dot>
                            <span className="capitalize">{g.status || 'unknown'}</span>
                          </Badge>
                        </div>
                        <div className="mt-3 grid grid-cols-2 gap-3 text-[11px]">
                          <div>
                            <p className="text-xs text-[#8c8c8c]">CPU</p>
                            <div className="mt-1">
                              <PctBar pct={normalizeFraction(g.cpu) * 100} />
                            </div>
                          </div>
                          <div>
                            <p className="text-xs text-[#8c8c8c]">Memory</p>
                            <p className="mt-1 font-mono text-[#d4d4d4]">
                              {formatBytes(g.mem)} / {formatBytes(g.maxmem)} ({memPct.toFixed(0)}%)
                            </p>
                          </div>
                        </div>
                        <div className="mt-3 flex items-center justify-end gap-1 border-t border-white/[0.06] pt-2.5">
                          {busyAction ? (
                            <span className="flex items-center gap-1.5 text-[11px] capitalize text-[#8c8c8c]">
                              <Spinner className="size-3.5" />
                              {busyAction}…
                            </span>
                          ) : (
                            <GuestActions
                              guest={g}
                              disabled={!canOperate}
                              onAction={(gg, a) => void doGuestAction(gg, a)}
                            />
                          )}
                        </div>
                      </Card>
                    );
                  })}
                </div>
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function GuestActions({
  guest,
  disabled,
  onAction,
}: {
  guest: ProxmoxGuest;
  disabled: boolean;
  onAction: (guest: ProxmoxGuest, action: 'start' | 'shutdown' | 'stop' | 'reboot') => void;
}) {
  const running = guest.status?.toLowerCase() === 'running';
  return (
    <>
      {running ? (
        <>
          <IconButton
            label="Graceful shutdown"
            icon={Power}
            tone="danger"
            disabled={disabled}
            onClick={() => onAction(guest, 'shutdown')}
          />
          <IconButton
            label="Reboot guest"
            icon={RotateCw}
            disabled={disabled}
            onClick={() => onAction(guest, 'reboot')}
          />
          <IconButton
            label="Force stop"
            icon={Square}
            tone="danger"
            disabled={disabled}
            onClick={() => onAction(guest, 'stop')}
          />
        </>
      ) : (
        <IconButton
          label="Start guest"
          icon={Play}
          tone="success"
          disabled={disabled}
          onClick={() => onAction(guest, 'start')}
        />
      )}
    </>
  );
}

function nodeName(node: ProxmoxNode, idx: number): string {
  return String(node.node ?? node.name ?? `node-${idx + 1}`);
}

function normalizeFraction(value: number | null | undefined): number {
  if (value === null || value === undefined || Number.isNaN(value)) return 0;
  // Proxmox reports CPU as a 0..1 fraction; tolerate 0..100 values too.
  return value <= 1 ? value : value / 100;
}

function toneText(tone: 'emerald' | 'amber' | 'rose'): string {
  return tone === 'rose' ? 'text-rose-300' : tone === 'amber' ? 'text-amber-300' : 'text-emerald-300';
}

function toneBar(tone: 'emerald' | 'amber' | 'rose'): string {
  return tone === 'rose' ? 'bg-rose-400' : tone === 'amber' ? 'bg-amber-400' : 'bg-emerald-400';
}

function PctBar({ pct }: { pct: number }) {
  const clamped = Math.max(0, Math.min(100, pct));
  const tone = pctTone(clamped);
  return (
    <div className="min-w-[96px]">
      <span className={classNames('font-mono text-xs', toneText(tone))}>{clamped.toFixed(1)}%</span>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
        <div className={classNames('h-full rounded-full', toneBar(tone))} style={{ width: `${clamped}%` }} />
      </div>
    </div>
  );
}

function NodeCard({ node }: { node: ProxmoxNode }) {
  const name = String(node.node ?? node.name ?? 'node');
  const ok = String(node.status ?? '').toLowerCase() === 'online';
  const cpuPct = normalizeFraction(typeof node.cpu === 'number' ? node.cpu : 0) * 100;
  const mem = typeof node.mem === 'number' ? node.mem : 0;
  const maxmem = typeof node.maxmem === 'number' ? node.maxmem : 0;
  const memPct = toPercent(mem, maxmem);
  const uptime = typeof node.uptime === 'number' ? node.uptime : null;

  return (
    <Card className="p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <Server className="size-4 shrink-0 text-[#b3b3b3]" />
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-[#ffffff]">{name}</p>
            <p className="text-[11px] text-[#8c8c8c]">Proxmox VE node</p>
          </div>
        </div>
        <Badge tone={ok ? 'emerald' : 'amber'} dot>
          {String(node.status ?? 'unknown')}
        </Badge>
      </div>

      <div className="mt-4 space-y-3 text-[11px]">
        <div>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[#8c8c8c]">
              <Cpu className="size-3.5" />
              CPU
            </span>
            <span className={classNames('font-mono', toneText(pctTone(cpuPct)))}>{cpuPct.toFixed(1)}%</span>
          </div>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
            <div className={classNames('h-full rounded-full', toneBar(pctTone(cpuPct)))} style={{ width: `${cpuPct}%` }} />
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[#8c8c8c]">
              <MemoryStick className="size-3.5" />
              Memory
            </span>
            <span className="font-mono text-[#d4d4d4]">
              {formatBytes(mem)} / {formatBytes(maxmem)}
            </span>
          </div>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
            <div className={classNames('h-full rounded-full', toneBar(pctTone(memPct)))} style={{ width: `${memPct}%` }} />
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-white/[0.06] pt-2.5 text-[#8c8c8c]">
          <span className="inline-flex items-center gap-1.5">
            <Clock className="size-3.5" />
            Uptime
          </span>
          <span className="font-mono text-[#d4d4d4]">{uptime !== null ? formatUptime(uptime) : '—'}</span>
        </div>

        {typeof node.maxcpu === 'number' && (
          <div className="flex items-center justify-between gap-2 text-[#8c8c8c]">
            <span>Logical CPUs</span>
            <span className="font-mono text-[#d4d4d4]">{formatNumber(node.maxcpu)}</span>
          </div>
        )}
      </div>
    </Card>
  );
}

function ProxmoxConfigForm({
  configured,
  connected,
  onCancel,
  onSaved,
}: {
  configured: boolean;
  connected: boolean;
  onCancel?: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const toast = useToast();
  const [url, setUrl] = useState('https://192.168.1.10:8006');
  const [tokenId, setTokenId] = useState('');
  const [tokenSecret, setTokenSecret] = useState('');
  const [insecureTls, setInsecureTls] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const cleanUrl = url.trim().replace(/\/+$/, '');
    const cleanId = tokenId.trim();
    if (!cleanUrl) {
      setError('Enter the Proxmox API URL');
      return;
    }
    try {
      const parsed = new URL(cleanUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        setError('URL must start with https:// or http://');
        return;
      }
    } catch {
      setError('Enter a valid URL');
      return;
    }
    if (!cleanId || !cleanId.includes('!')) {
      setError('Token ID format: user@realm!token-name');
      return;
    }
    if (!tokenSecret.trim()) {
      setError('Enter the API token secret');
      return;
    }
    setSaving(true);
    try {
      await api('/api/proxmox/config', {
        method: 'POST',
        body: {
          url: cleanUrl,
          token_id: cleanId,
          token_secret: tokenSecret.trim(),
          insecure_tls: insecureTls,
        },
      });
      setTokenSecret('');
      await onSaved();
    } catch (err) {
      const msg = getErrorMessage(err);
      setError(msg);
      toast.error('Could not save Proxmox connection', msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="overflow-hidden">
      <div className="relative border-b border-white/[0.07] px-5 py-5 sm:px-6">
        <div className="relative flex items-start gap-4">
          <Cloud className="size-6 shrink-0 text-[#d4d4d4]" />
          <div>
            <h2 className="text-lg font-semibold text-white">
              {configured ? 'Update Proxmox VE connection' : 'Connect Proxmox VE'}
            </h2>
          </div>
        </div>
      </div>

      <form onSubmit={onSubmit} className="grid gap-5 p-5 sm:p-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="space-y-4">
          <Field label="Proxmox API URL" htmlFor="pve-url" hint="Web UI port is usually 8006">
            <input
              id="pve-url"
              className="input mono"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://192.168.1.10:8006"
              autoComplete="off"
              spellCheck={false}
              disabled={saving}
            />
          </Field>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="API token ID"
              htmlFor="pve-token-id"
              hint="user@realm!token-name"
            >
              <input
                id="pve-token-id"
                className="input mono"
                value={tokenId}
                onChange={(e) => setTokenId(e.target.value)}
                placeholder="dsd@pam!dashboard"
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
              />
            </Field>
            <Field
              label="API token secret"
              htmlFor="pve-token-secret"
              hint="Shown once in Proxmox"
            >
              <input
                id="pve-token-secret"
                type="password"
                className="input mono"
                value={tokenSecret}
                onChange={(e) => setTokenSecret(e.target.value)}
                placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                autoComplete="new-password"
                disabled={saving}
              />
            </Field>
          </div>

          <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3">
            <div>
              <p className="text-sm font-semibold text-[#ffffff]">Allow self-signed TLS certificates</p>
              <p className="mt-0.5 text-xs text-[#8c8c8c]">
                Default Proxmox installations use a self-signed certificate on port 8006. Disable only if your cluster
                uses a trusted certificate.
              </p>
            </div>
            <Toggle checked={insecureTls} onChange={setInsecureTls} label="Insecure TLS" disabled={saving} />
          </div>

          {error && <Notice tone="rose">{error}</Notice>}

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" type="submit" icon={KeyRound} loading={saving}>
              {configured ? 'Save Connection' : 'Connect to Proxmox'}
            </Button>
            {onCancel && (
              <Button variant="ghost" onClick={onCancel} disabled={saving}>
                Cancel
              </Button>
            )}
          </div>
        </div>

        <div className="space-y-3 rounded-xl border border-white/[0.07] bg-[#0a0a0a] p-4 text-xs leading-relaxed text-[#b3b3b3]">
          <p className="font-medium text-[#ffffff]">Create an API token</p>
          <ol className="list-decimal space-y-2 pl-4 text-[#b3b3b3]">
            <li>
              <span className="font-mono text-[#d4d4d4]">Datacenter → Permissions → Users</span> — create{' '}
              <span className="font-mono text-[#d4d4d4]">dsd@pam</span>
            </li>
            <li>
              <span className="font-mono text-[#d4d4d4]">Permissions → API Tokens</span> — add token, copy the secret
            </li>
            <li>
              Grant <span className="font-mono text-[#d4d4d4]">PVEAuditor</span> for read-only,{' '}
              <span className="font-mono text-[#d4d4d4]">PVEVMAdmin</span> for control
            </li>
          </ol>
          <p className="flex items-start gap-1.5 border-t border-white/[0.06] pt-3 text-[11px] text-[#8c8c8c]">
            {connected ? <Activity className="mt-0.5 size-3.5 shrink-0 text-emerald-400" /> : <X className="mt-0.5 size-3.5 shrink-0 text-[#8c8c8c]" />}
            The token secret is stored on the DSD server and never returned by the API.
          </p>
        </div>
      </form>
    </Card>
  );
}
