import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Clock,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Link2,
  RefreshCw,
  Search,
  ShieldCheck,
  Terminal,
  TriangleAlert,
} from 'lucide-react';
import { api, getErrorMessage } from '../lib/api';
import { useInterval, useWebSocket } from '../lib/ws';
import { classNames, formatRelative } from '../lib/format';
import type { TailscaleLoginResponse, TailscalePeer } from '../types';
import { useAuth } from '../contexts/AuthContext';
import { useStatus } from '../contexts/StatusContext';
import { useTelemetry } from '../contexts/TelemetryContext';
import { stripAnsi } from '../components/LogsDrawer';
import {
  Badge,
  Button,
  buttonClasses,
  Card,
  CopyButton,
  EmptyState,
  Field,
  IconButton,
  Notice,
  PageHeader,
  Skeleton,
  Spinner,
  Toggle,
} from '../components/ui';
import { TailscaleIcon } from '../components/BrandIcons';
import { useToast } from '../components/Toast';

type InstallStatus = 'idle' | 'starting' | 'installing' | 'done-success' | 'done-failure';

export function TailscalePage() {
  const toast = useToast();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const {
    tailscale,
    tailscaleLoading,
    tailscaleError,
    refreshTailscale,
  } = useStatus();
  const { snapshot } = useTelemetry();

  /* ----------------------------- status ----------------------------- */
  const [refreshing, setRefreshing] = useState(false);
  const manualRefresh = async () => {
    setRefreshing(true);
    await refreshTailscale(true);
    setRefreshing(false);
  };

  const state = tailscale?.backend_state ?? '';
  const installed = Boolean(tailscale?.installed) && state !== 'NotInstalled';
  const connected = installed && state === 'Running';

  const prevStateRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevStateRef.current;
    if (prev !== null && prev !== 'Running' && state === 'Running') {
      toast.success('Tailscale connected', tailscale?.self_node?.dns_name || undefined);
    }
    prevStateRef.current = state;
  }, [state, tailscale?.self_node?.dns_name, toast]);

  useInterval(
    () => {
      void refreshTailscale(true);
    },
    connected ? 15000 : 3500,
  );

  /* ---------------------------- installer --------------------------- */
  const [installJobId, setInstallJobId] = useState<string | null>(null);
  const [installLogs, setInstallLogs] = useState<string[]>([]);
  const [installStatus, setInstallStatus] = useState<InstallStatus>('idle');
  const [installError, setInstallError] = useState<string | null>(null);
  const installDoneRef = useRef(false);
  const installStatusRef = useRef<InstallStatus>('idle');
  installStatusRef.current = installStatus;
  const installLogRef = useRef<HTMLDivElement>(null);

  const appendInstallLines = useCallback((lines: string[]) => {
    if (lines.length === 0) return;
    setInstallLogs((prev) => [...prev, ...lines].slice(-1000));
  }, []);

  const startInstall = async () => {
    setInstallError(null);
    setInstallLogs([]);
    setInstallJobId(null);
    installDoneRef.current = false;
    setInstallStatus('starting');
    try {
      const res = await api<{ job_id: string }>('/api/tailscale/install', { method: 'POST' });
      if (!res?.job_id) throw new Error('Backend did not return an installer job id.');
      appendInstallLines([
        '$ curl -fsSL https://tailscale.com/install.sh | sh',
        `Starting Tailscale installation job ${res.job_id}…`,
      ]);
      setInstallJobId(res.job_id);
      setInstallStatus('installing');
    } catch (err) {
      const msg = getErrorMessage(err);
      setInstallError(msg);
      setInstallStatus('idle');
      toast.error('Could not start installation', msg);
    }
  };

  const jobUrl =
    installJobId && installStatus === 'installing'
      ? `/api/ws/tailscale/install/${encodeURIComponent(installJobId)}`
      : null;

  const { status: jobSocketStatus } = useWebSocket(
    jobUrl,
    {
      onOpen: () => appendInstallLines(['— connected to installer output —']),
      onMessage: (ev) => {
        if (typeof ev.data !== 'string') return;
        const raw = ev.data;
        let obj: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            obj = parsed as Record<string, unknown>;
          }
        } catch {
          // plain installer output
        }
        if (obj && obj.done === true) {
          installDoneRef.current = true;
          const success = Boolean(obj.success);
          appendInstallLines([success ? 'Installation complete' : 'Installation failed']);
          setInstallStatus(success ? 'done-success' : 'done-failure');
          if (success) {
            toast.success('Tailscale installed');
            void refreshTailscale(true);
          } else {
            toast.error('Tailscale installation failed', 'See installer output');
          }
          return;
        }
        let text = raw;
        if (obj) {
          if (typeof obj.line === 'string') text = obj.line;
          else if (typeof obj.message === 'string') text = obj.message;
        }
        const cleaned = stripAnsi(text).replace(/\r/g, '');
        const parts = cleaned.split('\n');
        if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
        appendInstallLines(parts);
      },
      onClose: () => {
        if (!installDoneRef.current && installStatusRef.current === 'installing') {
          appendInstallLines(['Installer stream closed before completion']);
          setInstallStatus('done-failure');
        }
      },
    },
    { reconnect: false },
  );

  useEffect(() => {
    const el = installLogRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [installLogs]);

  /* ------------------------------ login ------------------------------ */
  const [authKey, setAuthKey] = useState('');
  const [showAuthKey, setShowAuthKey] = useState(false);
  const [hostnameInput, setHostnameInput] = useState('');
  const [acceptRoutes, setAcceptRoutes] = useState(false);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginResult, setLoginResult] = useState<TailscaleLoginResponse | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);

  const startLogin = async () => {
    setLoginBusy(true);
    setLoginError(null);
    try {
      const res = await api<TailscaleLoginResponse>('/api/tailscale/login', {
        method: 'POST',
        body: {
          auth_key: authKey.trim() || null,
          hostname: hostnameInput.trim() || null,
          accept_routes: acceptRoutes,
        },
      });
      setLoginResult(res);
      setAuthKey('');
      if (res.backend_state === 'Running') {
        toast.success('Connected to Tailscale', res.message || undefined);
      } else if (res.auth_url) {
        toast.info('Sign-in link ready');
      } else {
        toast.info('Tailscale login started', res.message || 'Waiting for approval…');
      }
      await refreshTailscale(true);
    } catch (err) {
      const msg = getErrorMessage(err);
      setLoginError(msg);
      toast.error('Tailscale login failed', msg);
    } finally {
      setLoginBusy(false);
    }
  };

  /* ------------------------------ serve ------------------------------ */
  const [servePort, setServePort] = useState(() => {
    const p = window.location.port;
    return p && p !== '5173' ? p : '8440';
  });
  const [serveBusy, setServeBusy] = useState(false);
  const [serveError, setServeError] = useState<string | null>(null);

  const applyServe = async (enable: boolean) => {
    const portNum = Number(servePort);
    if (enable && (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)) {
      setServeError('Port must be a whole number between 1 and 65535');
      return;
    }
    setServeBusy(true);
    setServeError(null);
    try {
      const res = await api<{ ok: boolean; serve_url: string | null }>('/api/tailscale/serve', {
        method: 'POST',
        body: { enable, port: Number.isInteger(portNum) ? portNum : 8440 },
      });
      if (enable) {
        toast.success('Tailscale HTTPS enabled', res.serve_url ?? undefined);
      } else {
        toast.success('Tailscale HTTPS disabled');
      }
      await refreshTailscale(true);
    } catch (err) {
      const msg = getErrorMessage(err);
      setServeError(msg);
      toast.error('Tailscale serve failed', msg);
    } finally {
      setServeBusy(false);
    }
  };

  /* ------------------------------ peers ------------------------------ */
  const [peerQuery, setPeerQuery] = useState('');
  const peers = tailscale?.peers ?? [];
  const filteredPeers = useMemo(() => {
    const q = peerQuery.trim().toLowerCase();
    if (!q) return peers;
    return peers.filter((p) =>
      [p.hostname, p.dns_name, p.os, ...(p.ips ?? []), p.relay ?? ''].join(' ').toLowerCase().includes(q),
    );
  }, [peers, peerQuery]);
  const onlinePeers = peers.filter((p) => p.online).length;

  /* ----------------------------- render ----------------------------- */
  const step1Done = installed;
  const step2Done = connected;
  const step3Done = connected && Boolean(tailscale?.serve_enabled);
  const step3Active = connected && !step3Done;

  const authUrl = loginResult?.auth_url ?? tailscale?.auth_url ?? null;
  const loginMessage = loginResult?.message ?? null;
  const installing = installStatus === 'starting' || installStatus === 'installing';
  const showInstallLog = installStatus !== 'idle' && (installLogs.length > 0 || installJobId !== null);

  const installLogPanel = showInstallLog ? (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-[#0a0a0a] px-4 py-3">
        <div className="flex items-center gap-2">
          <Terminal className="size-4 text-[#8c8c8c]" />
          <span className="text-xs font-medium text-[#ffffff]">Installer output</span>
          {installStatus === 'starting' && (
            <Badge tone="amber" dot>
              Starting…
            </Badge>
          )}
          {installStatus === 'installing' && (
            <Badge tone="cyan" dot>
              Installing… {jobSocketStatus === 'open' ? '' : '(connecting)'}
            </Badge>
          )}
          {installStatus === 'done-success' && (
            <Badge tone="emerald" dot>
              Installed
            </Badge>
          )}
          {installStatus === 'done-failure' && (
            <Badge tone="rose" dot>
              Failed
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-2">
          <CopyButton text={installLogs.join('\n')} label="Copy logs" size="sm" variant="secondary" />
          {installStatus === 'done-failure' && (
            <Button size="sm" variant="secondary" icon={RefreshCw} onClick={() => void startInstall()}>
              Retry install
            </Button>
          )}
        </div>
      </div>
      <div
        ref={installLogRef}
        className="h-72 overflow-auto bg-[#000000] px-4 py-3 font-mono text-xs leading-relaxed"
      >
        {installLogs.length === 0 ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-[#8c8c8c]">
            <Spinner /> Waiting for installer output…
          </div>
        ) : (
          installLogs.map((line, i) => (
            <div
              key={i}
              className={classNames(
                'whitespace-pre-wrap break-all',
                /\b(error|fatal|failed|failure|panic)\b/i.test(line)
                  ? 'text-rose-300/90'
                  : /\b(warn|warning)\b/i.test(line)
                    ? 'text-amber-200/90'
                    : /\bcomplete|success|installed\b/i.test(line)
                      ? 'text-emerald-300/90'
                      : 'text-[#d4d4d4]',
              )}
            >
              {line}
            </div>
          ))
        )}
      </div>
      {installStatus === 'done-success' && !installed && (
        <div className="flex flex-wrap items-center gap-2 border-t border-white/[0.07] bg-white/[0.02] px-4 py-2.5 text-xs text-[#b3b3b3]">
          <Spinner className="size-3.5" />
          Installation finished — refreshing Tailscale status…
          <Button size="xs" variant="ghost" icon={RefreshCw} onClick={() => void refreshTailscale(true)}>
            Check now
          </Button>
        </div>
      )}
    </Card>
  ) : null;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Tailscale Tunnel"
        actions={
          <IconButton
            tone="default"
            size="md"
            label="Refresh"
            icon={RefreshCw}
            loading={refreshing}
            onClick={() => void manualRefresh()}
          />
        }
      />

      {tailscaleError && <Notice tone="rose">Could not read Tailscale status: {tailscaleError}</Notice>}

      {tailscaleLoading && !tailscale ? (
        <div className="space-y-4">
          <Skeleton className="h-16 w-full rounded-xl" />
          <div className="grid gap-4 lg:grid-cols-2">
            <Skeleton className="h-80 rounded-xl" />
            <Skeleton className="h-80 rounded-xl" />
          </div>
        </div>
      ) : !tailscale ? (
        <EmptyState
          icon={TailscaleIcon}
          title="Tailscale status unavailable"
          action={
            <Button variant="secondary" icon={RefreshCw} onClick={() => void refreshTailscale()}>
              Try again
            </Button>
          }
        />
      ) : (
        <>
          {/* Guided stepper */}
          <Card className="flex flex-wrap items-center gap-x-2 gap-y-2 px-4 py-3">
            <StepChip n={1} label="Install Tailscale" done={step1Done} active={!step1Done} />
            <StepConnector done={step1Done} />
            <StepChip n={2} label="Sign in to tailnet" done={step2Done} active={installed && !connected} />
            <StepConnector done={step2Done} />
            <StepChip n={3} label="HTTPS Serve & Peers" done={step3Done} active={step3Active} />
            <span className="ml-auto hidden font-mono text-[11px] text-[#8c8c8c] sm:inline">
              {tailscale.daemon_running ? 'tailscaled running' : 'tailscaled stopped'}
            </span>
          </Card>

          {/* Step 1 — Not installed */}
          {!installed && (
            <>
              <Card className="relative overflow-hidden p-6">
                <div className="relative grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
                  <div>
                    <div className="flex items-start gap-4">
                      <Download className="size-6 shrink-0 text-[#d4d4d4]" />
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-lg font-semibold text-white">Step 1 · Install Tailscale</h2>
                          <Badge tone="amber" dot>
                            Not installed
                          </Badge>
                        </div>
                      </div>
                    </div>

                  </div>

                  <div className="flex flex-col justify-center gap-3 rounded-xl border border-white/[0.07] bg-[#0a0a0a] p-5">
                    <p className="text-xs font-medium text-[#8c8c8c]">Ready to install?</p>
                    <Button
                      variant="primary"
                      icon={Download}
                      loading={installing}
                      disabled={!isAdmin || installing}
                      title={isAdmin ? undefined : 'Administrator role required'}
                      onClick={() => void startInstall()}
                      className="mt-1 w-full"
                    >
                      {installing ? 'Installing Tailscale…' : installStatus === 'done-failure' ? 'Retry install' : 'Install Tailscale'}
                    </Button>
                    {installError && <Notice tone="rose">{installError}</Notice>}
                  </div>
                </div>
              </Card>
              {installLogPanel}
            </>
          )}

          {/* Step 2 — Needs login / stopped */}
          {installed && !connected && (
            <>
              <div className="grid gap-4 lg:grid-cols-2">
                <Card className="p-5">
                  <div className="flex items-start gap-3.5">
                    <KeyRound className="size-5 shrink-0 text-[#d4d4d4]" />
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-base font-semibold text-white">Step 2 · Connect this server</h2>
                        <Badge tone="amber" dot>
                          {state === 'NeedsLogin' ? 'Needs login' : 'Stopped'}
                        </Badge>
                      </div>
                    </div>
                  </div>

                  <div className="mt-5 space-y-4">
                    <Field
                      label="Auth key (optional)"
                      htmlFor="ts-auth-key"
                      hint="Blank = browser login"
                    >
                      <div className="relative">
                        <input
                          id="ts-auth-key"
                          type={showAuthKey ? 'text' : 'password'}
                          className="input mono pr-10 text-xs"
                          value={authKey}
                          onChange={(e) => setAuthKey(e.target.value)}
                          placeholder="tskey-auth-…"
                          autoComplete="off"
                          disabled={loginBusy}
                        />
                        <button
                          type="button"
                          onClick={() => setShowAuthKey((v) => !v)}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-[#8c8c8c] hover:text-[#ffffff]"
                          aria-label={showAuthKey ? 'Hide auth key' : 'Show auth key'}
                        >
                          {showAuthKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                        </button>
                      </div>
                    </Field>

                    <Field
                      label="Hostname (optional)"
                      htmlFor="ts-hostname"
                      hint="Defaults to machine hostname"
                    >
                      <input
                        id="ts-hostname"
                        className="input mono text-xs"
                        value={hostnameInput}
                        onChange={(e) => setHostnameInput(e.target.value)}
                        placeholder={snapshot?.hostname ? `${snapshot.hostname}.tailnet.ts.net` : 'homelab'}
                        disabled={loginBusy}
                      />
                    </Field>

                    <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3">
                      <div>
                        <p className="text-sm font-semibold text-[#ffffff]">Accept subnet routes</p>
                      </div>
                      <Toggle checked={acceptRoutes} onChange={setAcceptRoutes} label="Accept routes" disabled={loginBusy} />
                    </div>

                    {loginError && <Notice tone="rose">{loginError}</Notice>}

                    <Button
                      variant="primary"
                      icon={Link2}
                      loading={loginBusy}
                      disabled={!isAdmin || loginBusy}
                      title={isAdmin ? undefined : 'Administrator role required'}
                      onClick={() => void startLogin()}
                      className="w-full"
                    >
                      {loginBusy ? 'Starting tailscale up…' : 'Connect & Sign In'}
                    </Button>
                  </div>
                </Card>

                {/* Login link / approval card */}
                <Card className="flex flex-col p-5">
                  <div className="flex items-start gap-3.5">
                    <Globe className="size-5 shrink-0 text-[#d4d4d4]" />
                    <div>
                      <h2 className="text-base font-semibold text-white">Browser approval</h2>
                    </div>
                  </div>

                  <div className="mt-5 flex flex-1 flex-col justify-center">
                    {authUrl ? (
                      <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
                        <div className="flex items-center gap-2 text-xs font-medium text-[#d4d4d4]">
                          <ExternalLink className="size-3.5" />
                          Sign-in link ready
                        </div>
                        <p className="mt-2 break-all rounded-lg border border-white/10 bg-[#000000] px-3 py-2 font-mono text-[11px] leading-relaxed text-[#d4d4d4]">
                          {authUrl}
                        </p>
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          <a
                            href={authUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={buttonClasses('primary', 'md', 'flex-1')}
                          >
                            Open Tailscale Login
                            <ExternalLink className="size-4" />
                          </a>
                          <CopyButton text={authUrl} label="Copy link" variant="secondary" />
                        </div>
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#b3b3b3]">
                          <span className="inline-flex items-center gap-1.5">
                            <Spinner className="size-3.5" />
                            Waiting for approval — polling automatically…
                          </span>
                          <Button size="xs" variant="ghost" icon={RefreshCw} onClick={() => void refreshTailscale(true)}>
                            Check now
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="rounded-xl border border-dashed border-white/12 bg-white/[0.015] px-4 py-8 text-center">
                        <Link2 className="mx-auto mb-3 size-5 text-[#8c8c8c]" />
                        <p className="text-sm font-medium text-[#d4d4d4]">No sign-in link yet</p>
                      </div>
                    )}

                    {loginMessage && (
                      <Notice tone="cyan" icon={TriangleAlert} className="mt-3">
                        {loginMessage}
                      </Notice>
                    )}

                    {installStatus === 'done-success' && !installed && (
                      <Notice tone="emerald" icon={Check} className="mt-3">
                        Waiting for the Tailscale daemon
                      </Notice>
                    )}
                  </div>
                </Card>
              </div>
              {installLogPanel}
            </>
          )}

          {/* Step 3 — Connected */}
          {connected && (
            <>
              <div className="grid gap-4 lg:grid-cols-2">
                {/* Local node */}
                <Card className="relative overflow-hidden p-5">
                  <div className="relative">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <TailscaleIcon className="size-5 shrink-0 text-[#d4d4d4]" />
                        <div>
                          <p className="text-xs font-medium text-[#8c8c8c]">This node</p>
                          <h2 className="text-lg font-semibold text-white">
                            {tailscale.self_node?.hostname || snapshot?.hostname || 'homelab'}
                          </h2>
                        </div>
                      </div>
                      <Badge tone="emerald" dot>
                        Connected
                      </Badge>
                    </div>

                    {tailscale.self_node ? (
                      <div className="mt-5 space-y-3">
                        <div className="rounded-xl border border-white/[0.07] bg-[#0a0a0a] px-3.5 py-3">
                          <p className="text-xs font-medium text-[#8c8c8c]">MagicDNS name</p>
                          <div className="mt-1 flex items-center justify-between gap-2">
                            <span className="truncate font-mono text-sm text-[#ffffff]" title={tailscale.self_node.dns_name}>
                              {tailscale.self_node.dns_name || '—'}
                            </span>
                            {tailscale.self_node.dns_name && (
                              <CopyButton text={tailscale.self_node.dns_name} size="xs" variant="ghost" />
                            )}
                          </div>
                        </div>

                        <div className="rounded-xl border border-white/[0.07] bg-[#0a0a0a] px-3.5 py-3">
                          <p className="text-xs font-medium text-[#8c8c8c]">
                            Tailscale IP{tailscale.self_node.ips.length === 1 ? '' : 's'}
                          </p>
                          <div className="mt-1.5 space-y-1.5">
                            {(tailscale.self_node.ips ?? []).length === 0 ? (
                              <span className="font-mono text-xs text-[#8c8c8c]">—</span>
                            ) : (
                              tailscale.self_node.ips.map((ip) => (
                                <div key={ip} className="flex items-center justify-between gap-2">
                                  <span className="font-mono text-sm text-[#ffffff]">{ip}</span>
                                  <CopyButton text={ip} size="xs" variant="ghost" />
                                </div>
                              ))
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#8c8c8c]">
                          <Badge tone="zinc">OS · {tailscale.self_node.os || 'linux'}</Badge>
                          <Badge tone="zinc">Backend · {state}</Badge>
                        </div>
                      </div>
                    ) : (
                      <p className="mt-5 text-sm text-[#8c8c8c]">Loading node details</p>
                    )}
                  </div>
                </Card>

                {/* HTTPS serve */}
                <Card className="flex flex-col p-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3.5">
                      <ShieldCheck className="size-5 shrink-0 text-[#d4d4d4]" />
                      <div>
                        <h2 className="text-base font-semibold text-white">HTTPS serve</h2>
                      </div>
                    </div>
                    <Toggle
                      checked={Boolean(tailscale.serve_enabled)}
                      onChange={(next) => void applyServe(next)}
                      disabled={!isAdmin || serveBusy}
                      label="Enable Tailscale HTTPS serve"
                    />
                  </div>

                  <div className="mt-5 space-y-3">
                    <div className="flex flex-wrap items-end gap-2">
                      <div className="w-36">
                        <label className="label" htmlFor="ts-serve-port">
                          Local DSD port
                        </label>
                        <input
                          id="ts-serve-port"
                          className="input mono h-8"
                          inputMode="numeric"
                          value={servePort}
                          onChange={(e) => {
                            setServePort(e.target.value.replace(/[^\d]/g, ''));
                            setServeError(null);
                          }}
                          disabled={!isAdmin || serveBusy}
                        />
                      </div>
                      <Button
                        variant="secondary"
                        size="md"
                        icon={ShieldCheck}
                        loading={serveBusy && Boolean(tailscale.serve_enabled)}
                        disabled={!isAdmin || serveBusy || !tailscale.serve_enabled}
                        onClick={() => void applyServe(true)}
                        title={
                          !isAdmin
                            ? 'Administrator role required'
                            : tailscale.serve_enabled
                              ? 'Re-apply tailscale serve with this port'
                              : 'Enable HTTPS first'
                        }
                      >
                        Update port
                      </Button>
                    </div>

                    {serveError && <Notice tone="rose">{serveError}</Notice>}

                    {tailscale.serve_enabled ? (
                      <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3.5">
                        <div className="flex items-center gap-2 text-xs font-medium text-[#ffffff]">
                          <Check className="size-3.5" />
                          HTTPS serve is active
                        </div>
                        {tailscale.serve_url ? (
                          <>
                            <p className="mt-2 break-all font-mono text-sm text-[#ffffff]">{tailscale.serve_url}</p>
                            <div className="mt-2.5 flex flex-wrap items-center gap-2">
                              <a
                                href={tailscale.serve_url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={buttonClasses('secondary', 'sm')}
                              >
                                <ExternalLink className="size-3.5" />
                                Open HTTPS URL
                              </a>
                              <CopyButton text={tailscale.serve_url} label="Copy URL" size="sm" variant="secondary" />
                            </div>
                          </>
                        ) : (
                          <p className="mt-1.5 text-xs text-[#b3b3b3]">Waiting for the MagicDNS URL</p>
                        )}
                      </div>
                    ) : (
                      <div className="rounded-xl border border-dashed border-white/12 bg-white/[0.015] px-4 py-4 text-xs text-[#8c8c8c]">
                        Off — publishes DSD at{' '}
                        <span className="font-mono text-[#b3b3b3]">
                          https://{tailscale.self_node?.dns_name || 'this-node.tailnet.ts.net'}
                        </span>{' '}
                        on port <span className="font-mono text-[#d4d4d4]">{servePort || '8440'}</span>
                      </div>
                    )}
                  </div>
                </Card>
              </div>

              {/* Peers */}
              <Card className="p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="flex items-center gap-2 text-base font-semibold text-[#ffffff]">
                      Tailnet peers
                      <Badge tone={onlinePeers > 0 ? 'emerald' : 'zinc'}>
                        {onlinePeers} online
                      </Badge>
                      <Badge tone="zinc">{peers.length} total</Badge>
                    </h2>
                  </div>
                  <div className="relative w-full sm:w-64">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#8c8c8c]" />
                    <input
                      className="input h-8 pl-8 text-xs"
                      placeholder="Filter"
                      value={peerQuery}
                      onChange={(e) => setPeerQuery(e.target.value)}
                      aria-label="Filter tailnet peers"
                    />
                  </div>
                </div>

                {peers.length === 0 ? (
                  <EmptyState
                    className="mt-4"
                    icon={TailscaleIcon}
                    title="No other devices in your tailnet yet"
                  />
                ) : filteredPeers.length === 0 ? (
                  <p className="mt-4 rounded-xl border border-dashed border-white/10 px-4 py-6 text-center text-xs text-[#8c8c8c]">
                    No peers match “{peerQuery}”.
                  </p>
                ) : (
                  <>
                    {/* Desktop table */}
                    <div className="mt-4 hidden overflow-x-auto rounded-xl border border-white/[0.07] md:block">
                      <table className="w-full min-w-[820px] text-left text-sm">
                        <thead>
                          <tr className="border-b border-white/[0.07] bg-white/[0.02] text-xs text-[#8c8c8c]">
                            <th className="px-4 py-2.5 font-semibold">Device</th>
                            <th className="px-3 py-2.5 font-semibold">OS</th>
                            <th className="px-3 py-2.5 font-semibold">Tailscale IPs</th>
                            <th className="px-3 py-2.5 font-semibold">Status</th>
                            <th className="px-3 py-2.5 font-semibold">Connection</th>
                            <th className="px-3 py-2.5 font-semibold">Last seen</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/[0.05]">
                          {filteredPeers.map((p) => (
                            <PeerRow key={p.id || p.hostname} peer={p} />
                          ))}
                        </tbody>
                      </table>
                    </div>

                    {/* Mobile cards */}
                    <div className="mt-4 space-y-2.5 md:hidden">
                      {filteredPeers.map((p) => (
                        <div key={p.id || p.hostname} className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3.5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate text-sm font-semibold text-[#ffffff]">{p.hostname}</span>
                                {p.exit_node && <Badge tone="violet">Exit node</Badge>}
                              </div>
                              <p className="mt-0.5 truncate font-mono text-[11px] text-[#8c8c8c]">{p.dns_name}</p>
                            </div>
                            <PeerStatus peer={p} />
                          </div>
                          <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px]">
                            <Badge tone="zinc">{p.os || 'unknown'}</Badge>
                            <ConnectionBadge peer={p} />
                          </div>
                          <div className="mt-2 flex flex-wrap gap-1">
                            {(p.ips ?? []).map((ip) => (
                              <span
                                key={ip}
                                className="rounded border border-white/10 bg-[#000000] px-1.5 py-0.5 font-mono text-[11px] text-[#d4d4d4]"
                              >
                                {ip}
                              </span>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </Card>
            </>
          )}
        </>
      )}
    </div>
  );
}

function StepChip({ n, label, done, active }: { n: number; label: string; done: boolean; active: boolean }) {
  return (
    <div
      className={classNames(
        'inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
        done
          ? 'border-white/15 bg-white/[0.06] text-[#ffffff]'
          : active
            ? 'border-white/[0.16] bg-[#1a1a1a] text-[#93c5fd]'
            : 'border-white/10 bg-white/[0.02] text-[#8c8c8c]',
      )}
    >
      <span
        className={classNames(
          'flex size-5 items-center justify-center rounded-full text-[11px] font-medium',
          done
            ? 'bg-white/[0.12] text-[#ffffff]'
            : active
              ? 'bg-[#2563eb]/25 text-[#93c5fd]'
              : 'bg-white/[0.06] text-[#8c8c8c]',
        )}
      >
        {done ? <Check className="size-3" /> : n}
      </span>
      {label}
    </div>
  );
}

function StepConnector({ done }: { done: boolean }) {
  return <div className={classNames('hidden h-px w-6 sm:block', done ? 'bg-white/25' : 'bg-white/10')} />;
}


function PeerStatus({ peer }: { peer: TailscalePeer }) {
  return peer.online ? (
    <Badge tone="emerald" dot>
      Online
    </Badge>
  ) : (
    <Badge tone="zinc" dot>
      Offline
    </Badge>
  );
}

function ConnectionBadge({ peer }: { peer: TailscalePeer }) {
  if (!peer.online) {
    return (
      <Badge tone="zinc">
        <Clock className="size-3" />
        Offline
      </Badge>
    );
  }
  if (peer.direct) {
    return (
      <Badge tone="emerald">
        <Check className="size-3" />
        Direct
      </Badge>
    );
  }
  return (
    <Badge tone="amber">
      DERP{peer.relay ? ` · ${peer.relay}` : ' relay'}
    </Badge>
  );
}

function PeerRow({ peer }: { peer: TailscalePeer }) {
  const ips = peer.ips ?? [];
  return (
    <tr className="transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-white/[0.025]">
      <td className="max-w-[260px] px-4 py-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate font-semibold text-[#ffffff]">{peer.hostname}</span>
          {peer.exit_node && <Badge tone="violet">Exit node</Badge>}
        </div>
        <p className="mt-0.5 truncate font-mono text-[11px] text-[#8c8c8c]" title={peer.dns_name}>
          {peer.dns_name || '—'}
        </p>
      </td>
      <td className="px-3 py-3 align-top">
        <Badge tone="zinc">{peer.os || 'unknown'}</Badge>
      </td>
      <td className="max-w-[220px] px-3 py-3 align-top">
        <div className="flex flex-wrap gap-1" title={ips.join('\n')}>
          {ips.length === 0 ? (
            <span className="text-xs text-[#8c8c8c]">—</span>
          ) : (
            ips.slice(0, 2).map((ip) => (
              <span
                key={ip}
                className="rounded border border-white/10 bg-[#000000] px-1.5 py-0.5 font-mono text-[11px] text-[#d4d4d4]"
              >
                {ip}
              </span>
            ))
          )}
          {ips.length > 2 && (
            <span className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[11px] text-[#b3b3b3]">
              +{ips.length - 2}
            </span>
          )}
        </div>
      </td>
      <td className="px-3 py-3 align-top">
        <PeerStatus peer={peer} />
      </td>
      <td className="px-3 py-3 align-top">
        <ConnectionBadge peer={peer} />
      </td>
      <td className="whitespace-nowrap px-3 py-3 align-top text-xs text-[#8c8c8c]">
        {peer.online ? 'Now' : formatRelative(peer.last_seen)}
      </td>
    </tr>
  );
}
