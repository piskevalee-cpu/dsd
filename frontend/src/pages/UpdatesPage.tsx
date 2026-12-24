import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpCircle, CheckCircle2, Clock, Download, Package, RefreshCw } from 'lucide-react';
import { api, getErrorMessage } from '../lib/api';
import {
  classNames,
  formatDateTime,
  formatRelative,
  parseDate,
  shortDigest,
} from '../lib/format';
import type { ContainerUpdate, HostUpdateApplyResponse, HostUpdateStatus, UpdatesResponse } from '../types';
import { useAuth } from '../contexts/AuthContext';
import {
  Badge,
  Button,
  buttonClasses,
  Card,
  EmptyState,
  EngineBadge,
  IconButton,
  Notice,
  PageHeader,
  SectionTitle,
  Skeleton,
  Spinner,
} from '../components/ui';
import { useConfirm } from '../components/Confirm';
import { useToast } from '../components/Toast';
import { SudoPasswordModal } from '../components/SudoPasswordModal';

function updateStatus(u: ContainerUpdate): { tone: 'amber' | 'emerald' | 'zinc'; label: string } {
  if (u.update_available) return { tone: 'amber', label: 'Update available' };
  if (u.local_digest && u.remote_digest) return { tone: 'emerald', label: 'Up to date' };
  return { tone: 'zinc', label: 'No digest data' };
}

export function UpdatesPage() {
  const toast = useToast();
  const confirm = useConfirm();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [data, setData] = useState<UpdatesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [hostStatus, setHostStatus] = useState<HostUpdateStatus | null>(null);
  const [hostSudoOpen, setHostSudoOpen] = useState(false);
  const [hostApplying, setHostApplying] = useState(false);
  const hostWasRunning = useRef(false);
  const hostOutputRef = useRef<HTMLPreElement | null>(null);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api<UpdatesResponse>('/api/updates');
      setData({
        containers: res.containers ?? [],
        host_packages: res.host_packages ?? { manager: null, pending_count: 0, checked_at: null },
        check_interval_hours: res.check_interval_hours,
        last_checked_at: res.last_checked_at ?? null,
        next_check_at: res.next_check_at ?? null,
      });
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

  const loadHostStatus = useCallback(async () => {
    try {
      const res = await api<HostUpdateStatus>('/api/updates/host/status');
      setHostStatus(res);
      if (hostWasRunning.current && !res.running) {
        void load(true);
      }
      hostWasRunning.current = res.running;
    } catch {
      // Host status is informational; the main updates list still loads.
    }
  }, [load]);

  useEffect(() => {
    void loadHostStatus();
  }, [loadHostStatus]);

  useEffect(() => {
    if (!hostStatus?.running) return;
    const id = window.setInterval(() => {
      void loadHostStatus();
    }, 1200);
    return () => window.clearInterval(id);
  }, [hostStatus?.running, loadHostStatus]);

  useEffect(() => {
    const el = hostOutputRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [hostStatus?.output]);

  const HOST_LOG_TTL_MS = 5 * 60 * 1000;
  const [hostLogExpired, setHostLogExpired] = useState(false);

  useEffect(() => {
    if (!hostStatus || hostStatus.running) {
      setHostLogExpired(false);
      return;
    }
    const finishedDate = parseDate(hostStatus.finished_at ?? hostStatus.started_at);
    if (!finishedDate) {
      setHostLogExpired(false);
      return;
    }
    const remaining = finishedDate.getTime() + HOST_LOG_TTL_MS - Date.now();
    if (remaining <= 0) {
      setHostLogExpired(true);
      return;
    }
    setHostLogExpired(false);
    const id = window.setTimeout(() => setHostLogExpired(true), remaining);
    return () => window.clearTimeout(id);
  }, [hostStatus, HOST_LOG_TTL_MS]);

  const applyHostPackages = async (sudoPassword: string) => {
    setHostApplying(true);
    try {
      const res = await api<HostUpdateApplyResponse>('/api/updates/host/apply', {
        method: 'POST',
        body: { sudo_password: sudoPassword },
        suppressUnauthorized: true,
      });
      setHostStatus(res.status);
      hostWasRunning.current = res.status.running;
      toast.success('Host OS update started', res.manager ?? undefined);
      void loadHostStatus();
    } finally {
      setHostApplying(false);
    }
  };

  const checkNow = async () => {
    setChecking(true);
    try {
      const res = await api<UpdatesResponse>('/api/updates/check', { method: 'POST' });
      if (res && Array.isArray(res.containers)) {
        setData({
          containers: res.containers,
          host_packages: res.host_packages ?? { manager: null, pending_count: 0, checked_at: null },
          check_interval_hours: res.check_interval_hours,
          last_checked_at: res.last_checked_at ?? null,
          next_check_at: res.next_check_at ?? null,
        });
      } else {
        await load(true);
      }
      setError(null);
      const count = (res?.containers ?? []).filter((c) => c.update_available).length;
      if (count > 0) {
        toast.warning(`${count} container update${count === 1 ? '' : 's'} available`);
      } else {
        toast.success('Everything is up to date');
      }
    } catch (err) {
      const msg = getErrorMessage(err);
      setError(msg);
      toast.error('Update check failed', msg);
    } finally {
      setChecking(false);
    }
  };

  const applyUpdate = async (u: ContainerUpdate) => {
    const ok = await confirm({
      title: `Update "${u.name}"?`,
      description: `Pull the latest ${u.image} and recreate the container${u.runtime_id ? ` (${u.engine} · ${u.runtime_id})` : ''}`,
      confirmLabel: 'Pull & Update',
    });
    if (!ok) return;
    const key = `${u.runtime_id}:${u.container_id}`;
    setBusy((prev) => ({ ...prev, [key]: true }));
    try {
      await api('/api/updates/apply', {
        method: 'POST',
        body: { runtime_id: u.runtime_id, container_id: u.container_id },
      });
      toast.success(`${u.name} updated`);
      await load(true);
    } catch (err) {
      toast.error(`Could not update ${u.name}`, getErrorMessage(err));
      await load(true);
    } finally {
      setBusy((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const containers = data?.containers ?? [];
  const updatesAvailable = useMemo(() => containers.filter((c) => c.update_available).length, [containers]);
  const hostPkgs = data?.host_packages;
  const lastChecked = useMemo(() => {
    const candidates = [data?.last_checked_at, hostPkgs?.checked_at, ...containers.map((c) => c.checked_at)].filter(
      (v): v is string => Boolean(v),
    );
    if (candidates.length === 0) return null;
    return candidates.sort().slice(-1)[0];
  }, [data?.last_checked_at, containers, hostPkgs]);
  const intervalHours = data?.check_interval_hours ?? 6;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Updates"
        actions={
          <>
            <IconButton
              tone="default"
              size="md"
              label="Reload"
              icon={RefreshCw}
              loading={loading && !data}
              onClick={() => void load()}
            />
            <Button variant="primary" icon={RefreshCw} loading={checking} onClick={() => void checkNow()}>
              {checking ? 'Checking registries…' : 'Check for Updates'}
            </Button>
          </>
        }
      />

      {error && !data && (
        <Notice
          tone="rose"
          action={
            <Button size="sm" variant="secondary" icon={RefreshCw} onClick={() => void load()}>
              Retry
            </Button>
          }
        >
          Could not load update status: {error}
        </Notice>
      )}

      {error && data && <Notice tone="rose">{error}</Notice>}

      {/* Summary strip */}
      <div className="grid grid-cols-3 gap-2 sm:gap-3">
        <Card className="flex items-center gap-2 p-3 sm:gap-3 sm:p-4">
          {updatesAvailable > 0 ? (
            <ArrowUpCircle className="size-5 shrink-0 text-[#b3b3b3] max-sm:hidden" />
          ) : (
            <CheckCircle2 className="size-5 shrink-0 text-[#b3b3b3] max-sm:hidden" />
          )}
          <div className="min-w-0">
            <p className="text-xs font-medium text-[#8c8c8c] max-sm:text-[11px]">Container images</p>
            <p className="mt-0.5 text-sm font-medium text-white max-sm:text-xs max-sm:leading-snug">
              {data
                ? updatesAvailable > 0
                  ? `${updatesAvailable} update${updatesAvailable === 1 ? '' : 's'} available`
                  : 'All running containers current'
                : 'Loading…'}
            </p>
          </div>
        </Card>

        <Card className="flex items-center gap-2 p-3 sm:gap-3 sm:p-4">
          <Package className="size-5 shrink-0 text-[#b3b3b3] max-sm:hidden" />
          <div className="min-w-0">
            <p className="text-xs font-medium text-[#8c8c8c] max-sm:text-[11px]">Host packages</p>
            <p className="mt-0.5 truncate text-sm font-medium text-white max-sm:whitespace-normal max-sm:text-xs max-sm:leading-snug">
              {data
                ? hostPkgs?.manager
                  ? `${hostPkgs.pending_count} pending · ${hostPkgs.manager}`
                  : 'No supported package manager'
                : 'Loading…'}
            </p>
          </div>
        </Card>

        <Card className="flex items-center gap-2 p-3 sm:gap-3 sm:p-4">
          <Clock className="size-5 shrink-0 text-[#b3b3b3] max-sm:hidden" />
          <div className="min-w-0">
            <p className="text-xs font-medium text-[#8c8c8c] max-sm:text-[11px]">Last checked</p>
            <p className="mt-0.5 truncate text-sm font-medium text-white" title={lastChecked ? formatDateTime(lastChecked) : undefined}>
              {lastChecked ? formatRelative(lastChecked) : 'Never checked'}
            </p>
            <p className="mt-0.5 truncate text-[11px] text-[#8c8c8c] max-sm:whitespace-normal max-sm:leading-snug">
              {intervalHours > 0 ? `Auto every ${intervalHours}h` : 'Manual only'}
              {' · '}
              <Link to="/settings" className="text-[#60a5fa] hover:underline max-sm:inline-flex max-sm:min-h-8 max-sm:items-center max-sm:py-1">
                Configure
              </Link>
            </p>
          </div>
        </Card>
      </div>

      {/* Host packages detail */}
      <Card className="p-3.5 sm:p-5">
        <SectionTitle
          title="Host OS package manager"
          actions={
            isAdmin ? (
              <Button
                variant="primary"
                size="sm"
                loading={hostApplying}
                disabled={
                  !hostPkgs?.manager ||
                  (hostPkgs?.pending_count ?? 0) === 0 ||
                  hostStatus?.running ||
                  hostApplying
                }
                title={
                  hostPkgs?.manager
                    ? (hostPkgs.pending_count ?? 0) === 0
                      ? 'No host packages pending'
                      : 'Install pending host OS updates'
                    : 'No supported package manager detected'
                }
                onClick={() => setHostSudoOpen(true)}
              >
                Install OS updates
              </Button>
            ) : undefined
          }
        />
        {loading && !data ? (
          <Skeleton className="mt-4 h-16 w-full" />
        ) : !hostPkgs?.manager ? (
          <div className="mt-4 rounded-xl border border-dashed border-white/10 bg-white/[0.015] px-4 py-4 text-xs text-[#8c8c8c]">
            No supported package manager detected (apt, dnf, pacman, apk, zypper)
          </div>
        ) : (
          <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-white/[0.07] bg-[#0a0a0a] px-4 py-3.5">
            <Badge tone="zinc" className="font-mono ">
              {hostPkgs.manager}
            </Badge>
            <Badge tone={hostPkgs.pending_count > 0 ? 'amber' : 'emerald'}>
              {hostPkgs.pending_count > 0
                ? `${hostPkgs.pending_count} package update${hostPkgs.pending_count === 1 ? '' : 's'} pending`
                : 'Up to date'}
            </Badge>
            <span className="text-[11px] text-[#8c8c8c]">
              Checked {hostPkgs.checked_at ? formatRelative(hostPkgs.checked_at) : '—'}
            </span>
          </div>
        )}

        {hostStatus &&
          !hostLogExpired &&
          (hostStatus.running || hostStatus.output || hostStatus.error) && (
          <div className="mt-4 space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs font-medium text-[#d4d4d4]">Host OS update</p>
              {hostStatus.manager && <Badge tone="zinc">{hostStatus.manager}</Badge>}
              {hostStatus.running ? (
                <Badge tone="amber" dot>
                  Running
                </Badge>
              ) : hostStatus.success ? (
                <Badge tone="emerald" dot>
                  Completed
                </Badge>
              ) : hostStatus.success === false ? (
                <Badge tone="rose" dot>
                  Failed
                </Badge>
              ) : null}
              {hostStatus.started_at && (
                <span className="text-[11px] text-[#8c8c8c]">
                  Started {formatRelative(hostStatus.started_at)}
                </span>
              )}
              {hostStatus.finished_at && (
                <span className="text-[11px] text-[#8c8c8c]">
                  Finished {formatRelative(hostStatus.finished_at)}
                </span>
              )}
              {hostStatus.exit_code !== null && (
                <span className="font-mono text-[11px] text-[#8c8c8c] tnum">exit {hostStatus.exit_code}</span>
              )}
            </div>
            {hostStatus.error && <Notice tone="rose">{hostStatus.error}</Notice>}
            {hostStatus.output && (
              <pre
                ref={hostOutputRef}
                className="code-panel max-h-80 overflow-auto whitespace-pre-wrap break-words p-4 text-xs leading-5"
              >
                {hostStatus.output}
              </pre>
            )}
          </div>
        )}
      </Card>

      {/* Containers */}
      <section aria-label="Container image updates" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[#ffffff]">Container images</h2>
          {data && (
            <span className="font-mono text-[11px] text-[#8c8c8c]">
              {containers.length} container{containers.length === 1 ? '' : 's'} · {updatesAvailable} update
              {updatesAvailable === 1 ? '' : 's'} available
            </span>
          )}
        </div>

        {loading && !data ? (
          <Card className="space-y-3 p-5">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-14 w-full" />
            ))}
          </Card>
        ) : containers.length === 0 ? (
          <EmptyState
            icon={Download}
            title="No containers to check"
            action={
              <Link to="/containers" className={buttonClasses('secondary', 'sm')}>
                Go to Containers
              </Link>
            }
          />
        ) : (
          <>
            {/* Desktop table */}
            <Card className="hidden overflow-hidden md:block">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[960px] text-left text-sm">
                  <thead>
                    <tr className="border-b border-white/[0.07] bg-white/[0.02] text-xs text-[#8c8c8c]">
                      <th className="px-4 py-2.5 font-semibold">Container</th>
                      <th className="px-3 py-2.5 font-semibold">Engine</th>
                      <th className="px-3 py-2.5 font-semibold">Local digest</th>
                      <th className="px-3 py-2.5 font-semibold">Remote digest</th>
                      <th className="px-3 py-2.5 font-semibold">Status</th>
                      <th className="px-3 py-2.5 text-right font-semibold">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.05]">
                    {containers.map((u) => {
                      const key = `${u.runtime_id}:${u.container_id}`;
                      const status = updateStatus(u);
                      const busyRow = Boolean(busy[key]);
                      return (
                        <tr key={key} className="transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-white/[0.025]">
                          <td className="max-w-[280px] px-4 py-3">
                            <p className="truncate font-semibold text-[#ffffff]">{u.name}</p>
                            <p className="mt-0.5 truncate font-mono text-[11px] text-[#8c8c8c]" title={u.image}>
                              {u.image}
                            </p>
                            <p className="mt-0.5 font-mono text-[11px] text-[#8c8c8c]">{u.runtime_id}</p>
                          </td>
                          <td className="px-3 py-3 align-top">
                            <EngineBadge engine={u.engine} />
                          </td>
                          <td className="px-3 py-3 align-top">
                            <DigestChip digest={u.local_digest} />
                          </td>
                          <td className="px-3 py-3 align-top">
                            <DigestChip digest={u.remote_digest} highlight={u.update_available} />
                          </td>
                          <td className="px-3 py-3 align-top">
                            <Badge tone={status.tone} dot>
                              {status.label}
                            </Badge>
                            <p className="mt-1 text-[11px] text-[#8c8c8c]" title={u.checked_at ? formatDateTime(u.checked_at) : undefined}>
                              {u.checked_at ? formatRelative(u.checked_at) : 'never checked'}
                            </p>
                          </td>
                          <td className="px-3 py-3 text-right align-top">
                            <Button
                              variant={u.update_available ? 'primary' : 'secondary'}
                              size="sm"
                              icon={Download}
                              loading={busyRow}
                              disabled={!u.update_available || busyRow}
                              title={u.update_available ? 'Pull latest image and recreate container' : 'Already up to date'}
                              onClick={() => void applyUpdate(u)}
                            >
                              {u.update_available ? 'Update' : 'Up to date'}
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>

            {/* Mobile cards */}
            <div className="space-y-3 md:hidden">
              {containers.map((u) => {
                const key = `${u.runtime_id}:${u.container_id}`;
                const status = updateStatus(u);
                const busyRow = Boolean(busy[key]);
                return (
                  <Card key={key} className="p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-[#ffffff]">{u.name}</p>
                        <p className="mt-0.5 break-all font-mono text-[11px] text-[#8c8c8c]">{u.image}</p>
                      </div>
                      <EngineBadge engine={u.engine} />
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-2 text-[11px]">
                      <div className="rounded-lg border border-white/[0.06] bg-[#0a0a0a] p-2.5">
                        <p className="text-xs text-[#8c8c8c]">Local</p>
                        <div className="mt-1">
                          <DigestChip digest={u.local_digest} />
                        </div>
                      </div>
                      <div className="rounded-lg border border-white/[0.06] bg-[#0a0a0a] p-2.5">
                        <p className="text-xs text-[#8c8c8c]">Remote</p>
                        <div className="mt-1">
                          <DigestChip digest={u.remote_digest} highlight={u.update_available} />
                        </div>
                      </div>
                    </div>
                    <div className="mt-3 flex items-center justify-between gap-2 border-t border-white/[0.06] pt-3">
                      <Badge tone={status.tone} dot>
                        {status.label}
                      </Badge>
                      <Button
                        variant={u.update_available ? 'primary' : 'secondary'}
                        size="sm"
                        icon={Download}
                        loading={busyRow}
                        disabled={!u.update_available || busyRow}
                        onClick={() => void applyUpdate(u)}
                      >
                        {u.update_available ? 'Update' : 'Up to date'}
                      </Button>
                    </div>
                  </Card>
                );
              })}
            </div>
          </>
        )}
      </section>

      {checking && (
        <p className="flex items-center gap-2 text-xs text-[#8c8c8c]">
          <Spinner className="size-3.5" />
          Checking registries
        </p>
      )}

      <SudoPasswordModal
        open={hostSudoOpen}
        title="Install OS updates"
        description="Enter the sudo password to install pending host OS updates"
        confirmLabel="Install updates"
        onClose={() => setHostSudoOpen(false)}
        onSubmit={applyHostPackages}
      />
    </div>
  );
}

function DigestChip({ digest, highlight = false }: { digest: string | null; highlight?: boolean }) {
  if (!digest) return <span className="font-mono text-xs text-[#8c8c8c]">—</span>;
  return (
    <span
      title={digest}
      className={classNames(
        'inline-flex cursor-help items-center rounded-md border px-2 py-0.5 font-mono text-[11px]',
        highlight
          ? 'border-white/[0.12] bg-[#e0a542]/[0.08] text-[#f0be67]'
          : 'border-white/10 bg-[#000000] text-[#d4d4d4]',
      )}
    >
      {shortDigest(digest)}
    </span>
  );
}
