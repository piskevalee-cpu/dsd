import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Bell,
  BellRing,
  Bookmark as BookmarkIcon,
  CheckCircle2,
  CircleAlert,
  Clock,
  ExternalLink,
  Gauge,
  Globe,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  Timer,
  Trash2,
  Webhook,
  X,
  Zap,
} from 'lucide-react';
import { api, getErrorMessage } from '../lib/api';
import { useInterval } from '../lib/ws';
import { classNames, formatDateTime, formatRelative, parseDate } from '../lib/format';
import { formatUptimePct } from '../lib/container';
import {
  eventMessage,
  eventSeverity,
  eventTime,
  isAlertActive,
  ruleCondition,
  ruleName,
  severityTone,
  webhookKind,
  webhookUrl,
  type SeverityLevel,
} from '../lib/alerts';
import type { AlertEvent, AlertRule, AlertsResponse, Bookmark, WebhookConfig } from '../types';
import { useAuth } from '../contexts/AuthContext';
import { useStatus } from '../contexts/StatusContext';
import { useTelemetry } from '../contexts/TelemetryContext';
import { BookmarkModal } from '../components/BookmarkModal';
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
  SectionTitle,
  Skeleton,
  StatusDot,
  Tabs,
  Toggle,
  type BadgeTone,
} from '../components/ui';
import { useConfirm } from '../components/Confirm';
import { useToast } from '../components/Toast';

type AlertsTab = 'events' | 'rules' | 'webhooks' | 'bookmarks';
type EventFilter = 'all' | 'active' | 'resolved';

function eventTimestamp(e: AlertEvent): number {
  const d = parseDate(eventTime(e));
  return d ? d.getTime() : 0;
}

function severityToneFor(severity: string | undefined): BadgeTone {
  return severityTone(eventSeverity({ severity }));
}

function severityLabel(severity: string | undefined): string {
  const level: SeverityLevel = eventSeverity({ severity });
  return level === 'critical' ? 'Critical' : level === 'warning' ? 'Warning' : 'Info';
}

function formatDuration(secs: number | undefined): string {
  if (secs === undefined || secs === null || Number.isNaN(secs)) return '—';
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.round(secs / 60)}m`;
  if (secs < 86400) return `${(secs / 3600).toFixed(1)}h`;
  return `${(secs / 86400).toFixed(1)}d`;
}

export function AlertsPage() {
  const toast = useToast();
  const { user } = useAuth();
  const { refreshAlerts: refreshGlobalAlerts } = useStatus();
  const { alertEvents, lastAlert } = useTelemetry();
  const canOperate = user?.role === 'admin' || user?.role === 'operator';

  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab = ((): AlertsTab => {
    const t = searchParams.get('tab');
    if (t === 'events' || t === 'rules' || t === 'webhooks' || t === 'bookmarks') return t;
    return 'events';
  })();
  const [tab, setTab] = useState<AlertsTab>(initialTab);
  useEffect(() => {
    const t = searchParams.get('tab');
    if (t === 'settings') {
      void navigate('/settings', { replace: true });
      return;
    }
    if (t === 'events' || t === 'rules' || t === 'webhooks' || t === 'bookmarks') {
      setTab(t);
    } else if (!t) {
      setTab('events');
    }
  }, [navigate, searchParams]);
  const changeTab = (next: AlertsTab) => {
    setTab(next);
    setSearchParams(next === 'events' ? {} : { tab: next }, { replace: true });
  };
  const [data, setData] = useState<AlertsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api<AlertsResponse>('/api/alerts');
      setData({
        rules: res.rules ?? [],
        events: res.events ?? [],
        webhooks: res.webhooks ?? [],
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

  // Refresh when a live telemetry alert arrives
  useEffect(() => {
    if (!lastAlert) return;
    void load(true);
  }, [lastAlert, load]);

  useInterval(() => {
    void load(true);
  }, 20000);

  const refresh = async () => {
    setRefreshing(true);
    await load(true);
    void refreshGlobalAlerts();
  };

  const notifyChanged = async () => {
    await load(true);
    void refreshGlobalAlerts();
  };

  // Merge live telemetry events with the API snapshot so new alerts show instantly
  const mergedEvents = useMemo<AlertEvent[]>(() => {
    const base = [...(data?.events ?? [])];
    for (const live of alertEvents) {
      if (live.id !== undefined) {
        const idx = base.findIndex((e) => e.id === live.id);
        if (idx >= 0) {
          base[idx] = live;
          continue;
        }
      }
      const stamp = eventTime(live);
      const dup = base.some(
        (e) =>
          (stamp && eventTime(e) === stamp && eventMessage(e) === eventMessage(live)) ||
          (live.rule_id !== undefined && e.rule_id === live.rule_id && isAlertActive(e) && isAlertActive(live) && stamp === eventTime(e)),
      );
      if (!dup) base.unshift(live);
    }
    return base.sort((a, b) => eventTimestamp(b) - eventTimestamp(a));
  }, [data?.events, alertEvents]);

  const activeCount = useMemo(() => mergedEvents.filter(isAlertActive).length, [mergedEvents]);

  const rules = data?.rules ?? [];
  const webhooks = data?.webhooks ?? [];

  const header = (
    <PageHeader
      title="Alerts"
      actions={
        tab !== 'bookmarks' ? (
          <Button variant="secondary" icon={RefreshCw} loading={refreshing} onClick={() => void refresh()}>
            Refresh
          </Button>
        ) : undefined
      }
    />
  );

  return (
    <div className="space-y-5">
      {header}

      <Tabs<AlertsTab>
        tabs={[
          { id: 'events', label: 'Events', icon: Bell, count: activeCount },
          { id: 'rules', label: 'Rules', icon: Gauge, count: rules.length },
          { id: 'webhooks', label: 'Webhooks', icon: Webhook, count: webhooks.length },
        ]}
        active={tab}
        onChange={changeTab}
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
          Could not load alerts: {error}
        </Notice>
      )}

      <div key={tab} className="animate-panel-in">
      {tab === 'events' && (
        <EventsTab
          events={mergedEvents}
          loading={loading && !data}
          liveEvents={alertEvents}
        />
      )}

      {tab === 'rules' && (
        <RulesTab
          rules={rules}
          loading={loading && !data}
          canOperate={canOperate}
          onChanged={notifyChanged}
          notifyError={(msg) => toast.error('Alert rule request failed', msg)}
        />
      )}

      {tab === 'webhooks' && (
        <WebhooksTab
          webhooks={webhooks}
          loading={loading && !data}
          canOperate={canOperate}
          onChanged={notifyChanged}
          notifyError={(msg) => toast.error('Webhook request failed', msg)}
        />
      )}

      {tab === 'bookmarks' && <BookmarksTab canOperate={canOperate} />}
      </div>
    </div>
  );
}

/* ================================================================== */
/* Alert events                                                        */
/* ================================================================== */

function EventsTab({
  events,
  loading,
  liveEvents,
}: {
  events: AlertEvent[];
  loading: boolean;
  liveEvents: AlertEvent[];
}) {
  const [filter, setFilter] = useState<EventFilter>('all');

  const stats = useMemo(() => {
    const active = events.filter(isAlertActive);
    return {
      active: active.length,
      critical: active.filter((e) => eventSeverity(e) === 'critical').length,
      resolved: events.length - active.length,
      total: events.length,
    };
  }, [events]);

  const filtered = useMemo(() => {
    if (filter === 'active') return events.filter(isAlertActive);
    if (filter === 'resolved') return events.filter((e) => !isAlertActive(e));
    return events;
  }, [events, filter]);

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-20 rounded-xl" />
          ))}
        </div>
        <Card className="space-y-3 p-5">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Stats */}
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <StatCard
          label="Firing now"
          value={stats.active}
          icon={BellRing}
          pulse={stats.active > 0}
        />
        <StatCard label="Critical" value={stats.critical} icon={CircleAlert} />
        <StatCard label="Resolved" value={stats.resolved} icon={CheckCircle2} />
        <StatCard label="Total events" value={stats.total} icon={Clock} />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg border border-white/10 bg-[#000000] p-0.5">
          {(
            [
              { id: 'all', label: 'All', count: stats.total },
              { id: 'active', label: 'Firing', count: stats.active },
              { id: 'resolved', label: 'Resolved', count: stats.resolved },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setFilter(opt.id)}
              className={classNames(
                'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                filter === opt.id ? 'bg-white/[0.1] text-white shadow-sm' : 'text-[#b3b3b3] hover:text-[#ffffff]',
              )}
            >
              {opt.label}
              <span className="rounded-full bg-white/[0.07] px-1.5 text-[11px] leading-4 text-[#b3b3b3] tnum">{opt.count}</span>
            </button>
          ))}
        </div>

        {liveEvents.length > 0 && (
          <span className="inline-flex items-center gap-1.5 text-[11px] text-[#8c8c8c]">
            <Zap className="size-3.5 text-[#8c8c8c]" />
            Live telemetry: {liveEvents.length} alert event{liveEvents.length === 1 ? '' : 's'} received this session
          </span>
        )}
      </div>

      {events.length === 0 ? (
        <EmptyState
          icon={CheckCircle2}
          title="No alert events yet"
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={Bell}
          title={filter === 'active' ? 'All clear — nothing firing' : 'No resolved alerts yet'}
        />
      ) : (
        <>
          {/* Desktop table */}
          <Card className="hidden overflow-hidden lg:block">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[940px] text-left text-sm">
                <thead>
                  <tr className="border-b border-white/[0.07] bg-white/[0.02] text-xs text-[#8c8c8c]">
                    <th className="px-4 py-2.5 font-semibold">Severity</th>
                    <th className="px-3 py-2.5 font-semibold">Event</th>
                    <th className="px-3 py-2.5 font-semibold">Condition</th>
                    <th className="px-3 py-2.5 font-semibold">Triggered</th>
                    <th className="px-3 py-2.5 font-semibold">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {filtered.map((e, i) => (
                    <EventRow key={eventKey(e, i)} event={e} />
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          {/* Mobile cards */}
          <div className="space-y-2.5 lg:hidden">
            {filtered.map((e, i) => (
              <EventCard key={eventKey(e, i)} event={e} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function eventKey(e: AlertEvent, index: number): string {
  if (e.id !== undefined) return `evt-${e.id}`;
  return `evt-${eventTime(e) ?? 'x'}-${e.rule_id ?? e.rule_name ?? 'r'}-${index}`;
}

function EventRow({ event }: { event: AlertEvent }) {
  const active = isAlertActive(event);
  const level = eventSeverity(event);
  const tone = severityTone(level);
  const time = eventTime(event);
  const condition =
    event.metric || event.value !== undefined || event.threshold !== undefined
      ? [event.metric, event.value !== undefined ? `= ${event.value}` : null, event.threshold !== undefined ? `threshold ${event.threshold}` : null]
          .filter(Boolean)
          .join(' · ')
      : null;

  return (
    <tr className={classNames('transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-white/[0.025]', active && level === 'critical' && 'bg-rose-500/[0.035]')}>
      <td className="px-4 py-3 align-top">
        <Badge tone={tone}>
          {severityLabel(event.severity)}
        </Badge>
      </td>
      <td className="max-w-[360px] px-3 py-3 align-top">
        <p className="font-medium text-[#ffffff]">{eventMessage(event)}</p>
        <p className="mt-0.5 font-mono text-[11px] text-[#8c8c8c]">
          {event.rule_name ?? event.name ?? event.metric ?? 'Alert'}
          {event.rule_id !== undefined ? ` · rule #${event.rule_id}` : ''}
        </p>
      </td>
      <td className="max-w-[240px] px-3 py-3 align-top">
        {condition ? (
          <span className="inline-block break-words rounded-md border border-white/10 bg-[#000000] px-2 py-0.5 font-mono text-[11px] text-[#d4d4d4]">
            {condition}
          </span>
        ) : (
          <span className="text-xs text-[#8c8c8c]">—</span>
        )}
      </td>
      <td className="whitespace-nowrap px-3 py-3 align-top text-xs text-[#b3b3b3]" title={time ? formatDateTime(time) : undefined}>
        {time ? formatRelative(time) : '—'}
      </td>
      <td className="whitespace-nowrap px-3 py-3 align-top">
        {active ? (
          <Badge tone={tone} dot>
            Firing
          </Badge>
        ) : (
          <Badge tone="zinc" dot>
            Resolved
          </Badge>
        )}
        {!active && event.resolved_at && (
          <p className="mt-1 text-[11px] text-[#8c8c8c]" title={formatDateTime(event.resolved_at)}>
            cleared {formatRelative(event.resolved_at)}
          </p>
        )}
      </td>
    </tr>
  );
}

function EventCard({ event }: { event: AlertEvent }) {
  const active = isAlertActive(event);
  const level = eventSeverity(event);
  const tone = severityTone(level);
  const time = eventTime(event);
  const Icon = level === 'critical' ? CircleAlert : level === 'warning' ? AlertTriangle : Bell;
  return (
    <Card
      className={classNames(
        'p-4',
        active && level === 'critical' && 'border-white/[0.16] bg-rose-500/[0.04]',
      )}
    >
      <div className="flex items-start gap-3">
        <Icon className="mt-0.5 size-4 shrink-0 text-[#b3b3b3]" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={tone}>
              {severityLabel(event.severity)}
            </Badge>
            {active ? (
              <Badge tone={tone} dot>
                Firing
              </Badge>
            ) : (
              <Badge tone="zinc" dot>
                Resolved
              </Badge>
            )}
          </div>
          <p className="mt-2 break-words text-sm font-semibold text-[#ffffff]">{eventMessage(event)}</p>
          <p className="mt-1 break-all font-mono text-[11px] text-[#8c8c8c]">
            {event.rule_name ?? event.name ?? event.metric ?? 'Alert'}
            {event.rule_id !== undefined ? ` · rule #${event.rule_id}` : ''}
          </p>
          {(event.value !== undefined || event.threshold !== undefined || event.metric) && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {event.metric && (
                <span className="rounded-md border border-white/10 bg-[#000000] px-1.5 py-0.5 font-mono text-[11px] text-[#d4d4d4]">
                  {event.metric}
                </span>
              )}
              {event.value !== undefined && (
                <span className="rounded-md border border-white/10 bg-[#000000] px-1.5 py-0.5 font-mono text-[11px] text-[#d4d4d4]">
                  value {event.value}
                </span>
              )}
              {event.threshold !== undefined && (
                <span className="rounded-md border border-white/10 bg-[#000000] px-1.5 py-0.5 font-mono text-[11px] text-[#d4d4d4]">
                  limit {event.threshold}
                </span>
              )}
            </div>
          )}
          <p className="mt-2 text-[11px] text-[#8c8c8c]" title={time ? formatDateTime(time) : undefined}>
            {time ? `Triggered ${formatRelative(time)}` : 'Trigger time unknown'}
            {!active && event.resolved_at ? ` · cleared ${formatRelative(event.resolved_at)}` : ''}
          </p>
        </div>
      </div>
    </Card>
  );
}

function StatCard({
  label,
  value,
  icon: Icon,
  pulse = false,
}: {
  label: string;
  value: number;
  icon: typeof Bell;
  pulse?: boolean;
}) {
  return (
    <Card className="flex items-center gap-3 p-4">
      <Icon className="size-5 shrink-0 text-[#b3b3b3]" />
      <div className="min-w-0">
        <p className="text-xs font-medium text-[#8c8c8c]">{label}</p>
        <p className="mt-0.5 flex items-center gap-2 text-xl font-semibold text-white tnum">
          {value}
          {pulse && value > 0 && <StatusDot status="down" className="ml-0.5" />}
        </p>
      </div>
    </Card>
  );
}

/* ================================================================== */
/* Alert rules                                                         */
/* ================================================================== */

const METRIC_SUGGESTIONS = [
  'cpu_pct',
  'mem_pct',
  'disk_pct',
  'swap_pct',
  'load_1',
  'load_5',
  'load_15',
  'temp_max',
  'net_rx',
  'net_tx',
];

interface RuleFormState {
  name: string;
  metric: string;
  operator: string;
  threshold: string;
  duration_secs: string;
  severity: 'info' | 'warning' | 'critical';
  enabled: boolean;
}

const DEFAULT_RULE_FORM: RuleFormState = {
  name: '',
  metric: 'cpu_pct',
  operator: '>',
  threshold: '85',
  duration_secs: '60',
  severity: 'warning',
  enabled: true,
};

function RulesTab({
  rules,
  loading,
  canOperate,
  onChanged,
  notifyError,
}: {
  rules: AlertRule[];
  loading: boolean;
  canOperate: boolean;
  onChanged: () => Promise<void>;
  notifyError: (msg: string) => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const [modalOpen, setModalOpen] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);

  const deleteRule = async (rule: AlertRule) => {
    const ok = await confirm({
      title: `Delete rule "${ruleName(rule)}"?`,
      description: 'DSD stops evaluating this threshold condition. Existing alert events are kept in history.',
      confirmLabel: 'Delete Rule',
      danger: true,
    });
    if (!ok) return;
    setDeletingId(rule.id);
    try {
      await api(`/api/alerts/rules/${rule.id}`, { method: 'DELETE' });
      toast.success(`Rule "${ruleName(rule)}" deleted`);
      await onChanged();
    } catch (err) {
      const msg = getErrorMessage(err);
      notifyError(msg);
      toast.error('Could not delete alert rule', msg);
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <SectionTitle
          title="Threshold rules"
          actions={
            <Button
              variant="primary"
              size="sm"
              icon={Plus}
              disabled={!canOperate}
              title={canOperate ? undefined : 'Operator or admin role required'}
              onClick={() => setModalOpen(true)}
            >
              New Rule
            </Button>
          }
        />

        <div className="mt-5">
          {loading ? (
            <div className="grid gap-3 md:grid-cols-2">
              {Array.from({ length: 4 }).map((_, i) => (
                <Skeleton key={i} className="h-36 rounded-xl" />
              ))}
            </div>
          ) : rules.length === 0 ? (
            <EmptyState
              icon={Gauge}
              title="No alert rules configured"
              action={
                <Button variant="primary" size="sm" icon={Plus} disabled={!canOperate} onClick={() => setModalOpen(true)}>
                  Create First Rule
                </Button>
              }
            />
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {rules.map((rule) => {
                const enabled = rule.enabled !== false;
                const tone = severityToneFor(rule.severity);
                return (
                  <div
                    key={rule.id}
                    className={classNames(
                      'rounded-xl border p-4 transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                      enabled
                        ? 'border-white/[0.07] bg-white/[0.02] hover:border-white/15'
                        : 'border-white/[0.05] bg-white/[0.01] opacity-65',
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-start gap-3">
                        <Gauge className="mt-0.5 size-4 shrink-0 text-[#b3b3b3]" />
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-[#ffffff]">{ruleName(rule)}</p>
                          <p className="mt-0.5 max-w-[260px] break-all rounded-md border border-white/10 bg-[#000000] px-2 py-1 font-mono text-[11px] text-[#ffffff]">
                            {ruleCondition(rule)}
                          </p>
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1.5">
                        <Badge tone={tone}>
                          {severityLabel(rule.severity)}
                        </Badge>
                        <Badge tone={enabled ? 'emerald' : 'zinc'} dot>
                          {enabled ? 'Enabled' : 'Disabled'}
                        </Badge>
                      </div>
                    </div>

                    <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-3">
                      <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#8c8c8c]">
                        <span className="inline-flex items-center gap-1.5">
                          <Timer className="size-3.5 text-[#8c8c8c]" />
                          for {formatDuration(rule.duration_secs)}
                        </span>
                        {rule.created_at && (
                          <span title={formatDateTime(rule.created_at)}>created {formatRelative(rule.created_at)}</span>
                        )}
                      </div>
                      <IconButton
                        label={`Delete rule ${ruleName(rule)}`}
                        icon={Trash2}
                        tone="danger"
                        disabled={!canOperate || deletingId === rule.id}
                        loading={deletingId === rule.id}
                        onClick={() => void deleteRule(rule)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Card>

      {modalOpen && (
        <RuleModal
          onClose={() => setModalOpen(false)}
          onCreated={async () => {
            await onChanged();
          }}
        />
      )}
    </div>
  );
}

function RuleModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => Promise<void> }) {
  const toast = useToast();
  const [form, setForm] = useState<RuleFormState>(DEFAULT_RULE_FORM);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const update = <K extends keyof RuleFormState>(key: K, value: RuleFormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setError(null);
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const name = form.name.trim();
    const metric = form.metric.trim();
    if (!name) {
      setError('Give this rule a name');
      return;
    }
    if (!metric) {
      setError('Enter the metric to monitor');
      return;
    }
    const threshold = Number(form.threshold);
    if (form.threshold.trim() === '' || Number.isNaN(threshold)) {
      setError('Threshold must be a number');
      return;
    }
    const duration = Number(form.duration_secs);
    if (!Number.isFinite(duration) || duration < 0) {
      setError('Duration must be a number of seconds');
      return;
    }
    setSaving(true);
    try {
      await api('/api/alerts/rules', {
        method: 'POST',
        body: {
          name,
          metric,
          operator: form.operator,
          threshold,
          duration_secs: Math.round(duration),
          severity: form.severity,
          enabled: form.enabled,
        },
      });
      toast.success(`Rule "${name}" created`, `${metric} ${form.operator} ${threshold} · ${form.severity}`);
      await onCreated();
      onClose();
    } catch (err) {
      const msg = getErrorMessage(err);
      setError(msg);
      toast.error('Could not create alert rule', msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      icon={Gauge}
      title="New Alert Rule"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="alert-rule-form" loading={saving}>
            Create Rule
          </Button>
        </>
      }
    >
      <form id="alert-rule-form" onSubmit={onSubmit} className="space-y-4">
        <Field label="Rule name" htmlFor="rule-name">
          <input
            id="rule-name"
            className="input"
            value={form.name}
            onChange={(e) => update('name', e.target.value)}
            placeholder="High CPU usage"
            autoFocus
            disabled={saving}
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Metric" htmlFor="rule-metric" hint="e.g. cpu_pct, mem_pct, disk_pct" className="sm:col-span-1">
            <input
              id="rule-metric"
              className="input mono"
              list="rule-metric-list"
              value={form.metric}
              onChange={(e) => update('metric', e.target.value)}
              placeholder="cpu_pct"
              disabled={saving}
              spellCheck={false}
            />
            <datalist id="rule-metric-list">
              {METRIC_SUGGESTIONS.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </Field>
          <Field label="Operator" htmlFor="rule-operator">
            <select
              id="rule-operator"
              className="input mono"
              value={form.operator}
              onChange={(e) => update('operator', e.target.value)}
              disabled={saving}
            >
              <option value=">">&gt; greater than</option>
              <option value=">=">&gt;= greater or equal</option>
              <option value="<">&lt; less than</option>
              <option value="<=">&lt;= less or equal</option>
              <option value="==">== equal</option>
              <option value="!=">!= not equal</option>
            </select>
          </Field>
          <Field label="Threshold" htmlFor="rule-threshold">
            <input
              id="rule-threshold"
              className="input mono"
              type="number"
              inputMode="decimal"
              step="any"
              value={form.threshold}
              onChange={(e) => update('threshold', e.target.value)}
              placeholder="85"
              disabled={saving}
            />
          </Field>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Duration (seconds)" htmlFor="rule-duration">
            <input
              id="rule-duration"
              className="input mono"
              type="number"
              inputMode="numeric"
              min={0}
              step={1}
              value={form.duration_secs}
              onChange={(e) => update('duration_secs', e.target.value)}
              disabled={saving}
            />
          </Field>
          <Field label="Severity" htmlFor="rule-severity">
            <select
              id="rule-severity"
              className="input"
              value={form.severity}
              onChange={(e) => update('severity', e.target.value as RuleFormState['severity'])}
              disabled={saving}
            >
              <option value="info">Info</option>
              <option value="warning">Warning</option>
              <option value="critical">Critical</option>
            </select>
          </Field>
        </div>

        <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3">
          <div>
            <p className="text-sm font-semibold text-[#ffffff]">Rule enabled</p>
          </div>
          <Toggle checked={form.enabled} onChange={(v) => update('enabled', v)} label="Rule enabled" disabled={saving} />
        </div>

        <div className="rounded-xl border border-white/[0.07] bg-[#0a0a0a] px-3.5 py-3">
          <p className="text-xs font-medium text-[#8c8c8c]">Condition preview</p>
          <p className="mt-1 font-mono text-xs text-[#ffffff]">
            {form.metric.trim() || 'metric'} {form.operator} {form.threshold.trim() || '?'} for{' '}
            {formatDuration(Number(form.duration_secs) || 0)}
          </p>
        </div>

        {error && <Notice tone="rose">{error}</Notice>}
      </form>
    </Modal>
  );
}

/* ================================================================== */
/* Webhook channels                                                    */
/* ================================================================== */

type WebhookKind = 'discord' | 'telegram' | 'ntfy' | 'gotify' | 'generic';

const WEBHOOK_KINDS: {
  value: WebhookKind;
  label: string;
  tone: BadgeTone;
  hint: string;
  placeholder: string;
}[] = [
  {
    value: 'discord',
    label: 'Discord',
    tone: 'violet',
    hint: 'Incoming webhook URL',
    placeholder: 'https://discord.com/api/webhooks/…',
  },
  {
    value: 'telegram',
    label: 'Telegram',
    tone: 'sky',
    hint: 'Bot token and chat ID',
    placeholder: '',
  },
  {
    value: 'ntfy',
    label: 'ntfy',
    tone: 'emerald',
    hint: 'Server and topic',
    placeholder: '',
  },
  {
    value: 'gotify',
    label: 'Gotify',
    tone: 'cyan',
    hint: 'Server URL and app token',
    placeholder: '',
  },
  {
    value: 'generic',
    label: 'Generic Webhook',
    tone: 'zinc',
    hint: 'HTTPS endpoint URL',
    placeholder: 'https://hooks.example.com/dsd',
  },
];

function kindMeta(kind: string) {
  return WEBHOOK_KINDS.find((k) => k.value === kind) ?? WEBHOOK_KINDS[WEBHOOK_KINDS.length - 1];
}

function maskWebhookUrl(url: string): string {
  if (!url) return '—';
  try {
    const u = new URL(url);
    const path = u.pathname.length > 28 ? `${u.pathname.slice(0, 28)}…` : u.pathname;
    return `${u.protocol}//${u.host}${path}`;
  } catch {
    return url.length > 48 ? `${url.slice(0, 48)}…` : url;
  }
}

function WebhooksTab({
  webhooks,
  loading,
  canOperate,
  onChanged,
  notifyError,
}: {
  webhooks: WebhookConfig[];
  loading: boolean;
  canOperate: boolean;
  onChanged: () => Promise<void>;
  notifyError: (msg: string) => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const [modalOpen, setModalOpen] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);

  const deleteWebhook = async (wh: WebhookConfig) => {
    const label = wh.name ?? kindMeta(webhookKind(wh)).label;
    const ok = await confirm({
      title: `Delete webhook "${label}"?`,
      description: 'Alert notifications will no longer be delivered to this channel.',
      confirmLabel: 'Delete Webhook',
      danger: true,
    });
    if (!ok) return;
    setDeletingId(wh.id);
    try {
      await api(`/api/alerts/webhooks/${wh.id}`, { method: 'DELETE' });
      toast.success(`Webhook "${label}" deleted`);
      await onChanged();
    } catch (err) {
      const msg = getErrorMessage(err);
      notifyError(msg);
      toast.error('Could not delete webhook', msg);
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <SectionTitle
          title="Webhook notification channels"
          actions={
            <Button
              variant="primary"
              size="sm"
              icon={Plus}
              disabled={!canOperate}
              title={canOperate ? undefined : 'Operator or admin role required'}
              onClick={() => setModalOpen(true)}
            >
              New Channel
            </Button>
          }
        />

        <div className="mt-5">
          {loading ? (
            <div className="grid gap-3 md:grid-cols-2">
              {Array.from({ length: 2 }).map((_, i) => (
                <Skeleton key={i} className="h-32 rounded-xl" />
              ))}
            </div>
          ) : webhooks.length === 0 ? (
            <EmptyState
              icon={Webhook}
              title="No notification channels yet"
              action={
                <Button variant="primary" size="sm" icon={Plus} disabled={!canOperate} onClick={() => setModalOpen(true)}>
                  Add First Channel
                </Button>
              }
            />
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {webhooks.map((wh) => {
                const kind = webhookKind(wh);
                const meta = kindMeta(kind);
                const url = webhookUrl(wh);
                const enabled = wh.enabled !== false;
                return (
                  <div
                    key={wh.id}
                    className={classNames(
                      'rounded-xl border p-4 transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                      enabled
                        ? 'border-white/[0.07] bg-white/[0.02] hover:border-white/15'
                        : 'border-white/[0.05] bg-white/[0.01] opacity-65',
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-start gap-3">
                        {kind === 'discord' ? (
                          <Zap className="mt-0.5 size-4 shrink-0 text-[#b3b3b3]" />
                        ) : kind === 'telegram' ? (
                          <Bell className="mt-0.5 size-4 shrink-0 text-[#b3b3b3]" />
                        ) : kind === 'ntfy' ? (
                          <BellRing className="mt-0.5 size-4 shrink-0 text-[#b3b3b3]" />
                        ) : kind === 'gotify' ? (
                          <Webhook className="mt-0.5 size-4 shrink-0 text-[#b3b3b3]" />
                        ) : (
                          <Link2 className="mt-0.5 size-4 shrink-0 text-[#b3b3b3]" />
                        )}
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="truncate text-sm font-semibold text-[#ffffff]">
                              {wh.name || meta.label}
                            </p>
                            <Badge tone={meta.tone}>{meta.label}</Badge>
                          </div>
                          <p className="mt-1 break-all font-mono text-[11px] text-[#8c8c8c]" title={url || undefined}>
                            {maskWebhookUrl(url)}
                          </p>
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1.5">
                        <Badge tone={enabled ? 'emerald' : 'zinc'} dot>
                          {enabled ? 'Enabled' : 'Disabled'}
                        </Badge>
                      </div>
                    </div>

                    <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-3">
                      <span className="text-[11px] text-[#8c8c8c]">
                        {wh.created_at ? `Added ${formatRelative(wh.created_at)}` : `Channel #${wh.id}`}
                      </span>
                      <div className="flex items-center gap-1">
                        {url && <CopyButton text={url} label="Copy URL" size="xs" variant="ghost" />}
                        <IconButton
                          label={`Delete webhook ${wh.name ?? meta.label}`}
                          icon={Trash2}
                          tone="danger"
                          disabled={!canOperate || deletingId === wh.id}
                          loading={deletingId === wh.id}
                          onClick={() => void deleteWebhook(wh)}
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

      {modalOpen && (
        <WebhookModal
          onClose={() => setModalOpen(false)}
          onCreated={async () => {
            await onChanged();
          }}
        />
      )}
    </div>
  );
}

function WebhookModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => Promise<void> }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<WebhookKind>('discord');
  const [enabled, setEnabled] = useState(true);
  const [url, setUrl] = useState('');
  const [tgToken, setTgToken] = useState('');
  const [tgChat, setTgChat] = useState('');
  const [ntfyServer, setNtfyServer] = useState('https://ntfy.sh');
  const [ntfyTopic, setNtfyTopic] = useState('');
  const [gotifyServer, setGotifyServer] = useState('');
  const [gotifyToken, setGotifyToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const meta = kindMeta(kind);

  const composedUrl = useMemo(() => {
    switch (kind) {
      case 'telegram': {
        const token = tgToken.trim();
        const chat = tgChat.trim();
        if (!token || !chat) return '';
        return `https://api.telegram.org/bot${token}/sendMessage?chat_id=${encodeURIComponent(chat)}`;
      }
      case 'ntfy': {
        const server = ntfyServer.trim().replace(/\/+$/, '');
        const topic = ntfyTopic.trim().replace(/^\/+/, '');
        if (!server || !topic) return '';
        return `${server}/${encodeURIComponent(topic)}`;
      }
      case 'gotify': {
        const server = gotifyServer.trim().replace(/\/+$/, '');
        const token = gotifyToken.trim();
        if (!server || !token) return '';
        return `${server}/message?token=${encodeURIComponent(token)}`;
      }
      case 'discord':
      case 'generic':
      default:
        return url.trim();
    }
  }, [kind, url, tgToken, tgChat, ntfyServer, ntfyTopic, gotifyServer, gotifyToken]);

  const changeKind = (next: WebhookKind) => {
    setKind(next);
    setError(null);
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const cleanName = name.trim();
    if (!cleanName) {
      setError('Give this channel a name');
      return;
    }
    if (!composedUrl) {
      setError('Complete the connection details');
      return;
    }
    try {
      const parsed = new URL(composedUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        setError('Webhook URL must use http:// or https://');
        return;
      }
    } catch {
      setError('The resulting webhook URL is not valid');
      return;
    }
    setSaving(true);
    try {
      await api('/api/alerts/webhooks', {
        method: 'POST',
        body: { name: cleanName, kind, url: composedUrl, enabled },
      });
      toast.success(`Channel "${cleanName}" added`);
      await onCreated();
      onClose();
    } catch (err) {
      const msg = getErrorMessage(err);
      setError(msg);
      toast.error('Could not add webhook channel', msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      icon={Webhook}
      title="New Webhook Channel"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="webhook-form" loading={saving}>
            Add Channel
          </Button>
        </>
      }
    >
      <form id="webhook-form" onSubmit={onSubmit} className="space-y-4">
        <Field label="Channel name" htmlFor="wh-name">
          <input
            id="wh-name"
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Name"
            autoFocus
            disabled={saving}
          />
        </Field>

        <div>
          <label className="label">Channel type</label>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            {WEBHOOK_KINDS.map((k) => (
              <button
                key={k.value}
                type="button"
                onClick={() => changeKind(k.value)}
                disabled={saving}
                className={classNames(
                  'rounded-xl border px-2.5 py-2 text-xs font-medium transition-[background-color,border-color,color,opacity,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                  kind === k.value
                    ? 'border-[#2563eb]/40 bg-[#2563eb]/[0.1] text-[#ffffff] ring-1 ring-[#2563eb]/15'
                    : 'border-white/[0.07] bg-white/[0.02] text-[#b3b3b3] hover:border-white/20 hover:text-[#ffffff]',
                )}
              >
                {k.label}
              </button>
            ))}
          </div>
        </div>

        {kind === 'telegram' ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Bot token" htmlFor="wh-tg-token" hint="From @BotFather">
              <input
                id="wh-tg-token"
                className="input mono text-xs"
                value={tgToken}
                onChange={(e) => setTgToken(e.target.value)}
                placeholder="123456789:AAH…"
                autoComplete="off"
                disabled={saving}
              />
            </Field>
            <Field label="Chat ID" htmlFor="wh-tg-chat" >
              <input
                id="wh-tg-chat"
                className="input mono text-xs"
                value={tgChat}
                onChange={(e) => setTgChat(e.target.value)}
                placeholder="-1001234567890"
                autoComplete="off"
                disabled={saving}
              />
            </Field>
          </div>
        ) : kind === 'ntfy' ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="ntfy server" htmlFor="wh-ntfy-server">
              <input
                id="wh-ntfy-server"
                className="input mono text-xs"
                value={ntfyServer}
                onChange={(e) => setNtfyServer(e.target.value)}
                placeholder="https://ntfy.sh"
                autoComplete="off"
                disabled={saving}
              />
            </Field>
            <Field label="Topic" htmlFor="wh-ntfy-topic" hint="Hard-to-guess topic name">
              <input
                id="wh-ntfy-topic"
                className="input mono text-xs"
                value={ntfyTopic}
                onChange={(e) => setNtfyTopic(e.target.value)}
                placeholder="dsd-alerts-8f3k"
                autoComplete="off"
                disabled={saving}
              />
            </Field>
          </div>
        ) : kind === 'gotify' ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Gotify server URL" htmlFor="wh-gotify-server">
              <input
                id="wh-gotify-server"
                className="input mono text-xs"
                value={gotifyServer}
                onChange={(e) => setGotifyServer(e.target.value)}
                placeholder="https://gotify.example.com"
                autoComplete="off"
                disabled={saving}
              />
            </Field>
            <Field label="App token" htmlFor="wh-gotify-token" hint="Application token from Gotify">
              <input
                id="wh-gotify-token"
                className="input mono text-xs"
                value={gotifyToken}
                onChange={(e) => setGotifyToken(e.target.value)}
                placeholder="A.xxxxxxxxxxxx"
                autoComplete="off"
                disabled={saving}
              />
            </Field>
          </div>
        ) : (
          <Field label="Webhook URL" htmlFor="wh-url" hint={meta.hint}>
            <input
              id="wh-url"
              className="input mono text-xs"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={meta.placeholder}
              autoComplete="off"
              spellCheck={false}
              disabled={saving}
            />
          </Field>
        )}

        <div className="rounded-xl border border-white/[0.07] bg-[#0a0a0a] px-3.5 py-3">
          <p className="flex items-center gap-1.5 text-xs font-medium text-[#8c8c8c]">
            <Link2 className="size-3" />
            Delivery URL preview
          </p>
          <p className="mt-1.5 break-all font-mono text-[11px] leading-relaxed text-[#d4d4d4]">
            {composedUrl || <span className="text-[#8c8c8c]">Complete the fields above</span>}
          </p>
        </div>

        <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3">
          <div>
            <p className="text-sm font-semibold text-[#ffffff]">Channel enabled</p>
          </div>
          <Toggle checked={enabled} onChange={setEnabled} label="Channel enabled" disabled={saving} />
        </div>

        {error && <Notice tone="rose">{error}</Notice>}
      </form>
    </Modal>
  );
}

/* ================================================================== */
/* Bookmarks manager                                                   */
/* ================================================================== */

function BookmarksTab({ canOperate }: { canOperate: boolean }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [bookmarks, setBookmarks] = useState<Bookmark[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Bookmark | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [query, setQuery] = useState('');

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api<{ bookmarks: Bookmark[] } | Bookmark[]>('/api/bookmarks');
      const list = Array.isArray(res) ? res : res.bookmarks ?? [];
      setBookmarks(list);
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
  useInterval(() => {
    void load(true);
  }, 20000);

  const refresh = () => {
    setRefreshing(true);
    void load(true);
  };

  const deleteBookmark = async (bm: Bookmark) => {
    const ok = await confirm({
      title: `Delete bookmark "${bm.name}"?`,
      description: 'This removes the bookmark from the Overview launcher and stops its health checks.',
      confirmLabel: 'Delete Bookmark',
      danger: true,
    });
    if (!ok) return;
    setDeletingId(bm.id);
    try {
      await api(`/api/bookmarks/${bm.id}`, { method: 'DELETE' });
      toast.success('Bookmark deleted', bm.name);
      await load(true);
    } catch (err) {
      toast.error('Could not delete bookmark', getErrorMessage(err));
    } finally {
      setDeletingId(null);
    }
  };

  const openAdd = () => {
    setEditing(null);
    setModalOpen(true);
  };
  const openEdit = (bm: Bookmark) => {
    setEditing(bm);
    setModalOpen(true);
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return bookmarks ?? [];
    return (bookmarks ?? []).filter((bm) =>
      [bm.name, bm.url, bm.category].join(' ').toLowerCase().includes(q),
    );
  }, [bookmarks, query]);

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <SectionTitle
          title="Bookmark health checks"
          actions={
            <>
              <div className="relative w-full sm:w-56">
                <input
                  className="input h-8 text-xs"
                  placeholder="Filter"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="Filter bookmarks"
                />
              </div>
              <IconButton label="Reload bookmarks" icon={RefreshCw} loading={refreshing} onClick={refresh} />
              <Button
                variant="primary"
                size="sm"
                icon={Plus}
                disabled={!canOperate}
                title={canOperate ? undefined : 'Operator or admin role required'}
                onClick={openAdd}
              >
                Add Bookmark
              </Button>
            </>
          }
        />

        <div className="mt-5">
          {error && !bookmarks && (
            <Notice
              tone="rose"
              action={
                <Button size="sm" variant="secondary" icon={RefreshCw} onClick={() => void load()}>
                  Retry
                </Button>
              }
            >
              Could not load bookmarks: {error}
            </Notice>
          )}

          {loading && !bookmarks ? (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <Skeleton key={i} className="h-36 rounded-xl" />
              ))}
            </div>
          ) : !bookmarks || bookmarks.length === 0 ? (
            <EmptyState
              icon={BookmarkIcon}
              title="No bookmarks yet"
              action={
                <Button variant="primary" size="sm" icon={Plus} disabled={!canOperate} onClick={openAdd}>
                  Add First Bookmark
                </Button>
              }
            />
          ) : filtered.length === 0 ? (
            <EmptyState
              icon={Globe}
              title="No bookmarks match your filter"
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  icon={X}
                  onClick={() => {
                    setQuery('');
                  }}
                >
                  Clear filter
                </Button>
              }
            />
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {filtered.map((bm) => {
                const tone = bm.status === 'up' ? 'emerald' : bm.status === 'down' ? 'rose' : 'zinc';
                return (
                  <div
                    key={bm.id}
                    className="flex flex-col rounded-xl border border-white/[0.07] bg-white/[0.02] p-4 transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-white/15"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-white/10 bg-white/[0.04]">
                          {bm.icon && /^https?:\/\//i.test(bm.icon) ? (
                            <img src={bm.icon} alt="" className="size-full object-cover" />
                          ) : bm.icon ? (
                            <span className="text-lg leading-none">{bm.icon}</span>
                          ) : (
                            <Globe className="size-5 text-[#b3b3b3]" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-[#ffffff]">{bm.name}</p>
                          <Badge tone="zinc" className="mt-1">
                            {bm.category || 'Services'}
                          </Badge>
                        </div>
                      </div>
                      <StatusDot
                        status={bm.status === 'up' ? 'up' : bm.status === 'down' ? 'down' : 'unknown'}
                      />
                    </div>

                    <a
                      href={bm.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-3 flex items-center gap-1.5 truncate font-mono text-[11px] text-[#8c8c8c] transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:text-[#60a5fa]"
                      title={bm.url}
                    >
                      <ExternalLink className="size-3 shrink-0" />
                      <span className="truncate">{bm.url}</span>
                    </a>

                    <div className="mt-3 flex flex-wrap items-center gap-1.5">
                      <Badge tone={tone} dot={bm.check_enabled}>
                        {bm.check_enabled ? (bm.status === 'up' ? 'Online' : bm.status === 'down' ? 'Offline' : 'Unknown') : 'Checks off'}
                      </Badge>
                      {bm.check_enabled && (
                        <>
                          <Badge tone="zinc" className="font-mono">
                            {bm.latency_ms !== null && bm.latency_ms !== undefined ? `${bm.latency_ms} ms` : '— ms'}
                          </Badge>
                          <Badge tone="zinc" className="font-mono">
                            {formatUptimePct(bm.uptime_24h)} 24h
                          </Badge>
                        </>
                      )}
                    </div>

                    <div className="mt-3 flex items-center justify-end gap-1 border-t border-white/[0.06] pt-2.5">
                      <Button
                        size="xs"
                        variant="ghost"
                        icon={Pencil}
                        disabled={!canOperate}
                        onClick={() => openEdit(bm)}
                      >
                        Edit
                      </Button>
                      <IconButton
                        label={`Delete bookmark ${bm.name}`}
                        icon={Trash2}
                        tone="danger"
                        disabled={!canOperate || deletingId === bm.id}
                        loading={deletingId === bm.id}
                        onClick={() => void deleteBookmark(bm)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Card>

      {modalOpen && (
        <BookmarkModal
          key={editing?.id ?? 'new'}
          open={modalOpen}
          bookmark={editing}
          onClose={() => {
            setModalOpen(false);
            setEditing(null);
          }}
          onSaved={() => {
            void load(true);
          }}
        />
      )}
    </div>
  );
}
