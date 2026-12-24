import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { stringify } from 'yaml';
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Container,
  ExternalLink,
  Layers,
  Plus,
  RefreshCw,
  Rocket,
  Server,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import { api, getErrorMessage } from '../lib/api';
import { classNames, sanitizeName } from '../lib/format';
import type {
  CatalogApp,
  DeployedContainerCheck,
  DeployPayload,
  Engine,
  EnvVar,
  HostPortInfo,
  HubRepoDetail,
  ImageInspectResult,
  PortMapping,
  RuntimeInfo,
  VolumeMapping,
} from '../types';
import {
  Button,
  CopyButton,
  Field,
  IconButton,
  Modal,
  Notice,
  Spinner,
} from './ui';
import { TagPicker, hubRepoForTags } from './TagPicker';
import { MarkdownView } from './MarkdownView';
import { useToast } from './Toast';

export interface DeploySeed {
  name: string;
  image: string;
  tag?: string;
  engine?: Engine;
  owner?: string | null;
  ports?: PortMapping[];
  volumes?: VolumeMapping[];
  env?: EnvVar[];
  description?: string;
  notes?: string | null;
  compose_yaml?: string | null;
  web_port?: number | null;
  restartPolicy?: string;
  readme?: string | null;
  sourceUrl?: string | null;
  customImage?: boolean;
  skipInspect?: boolean;
  repoForDocs?: string;
}

interface PortRow {
  id: number;
  host: string;
  container: string;
  proto: 'tcp' | 'udp';
}

interface VolumeRow {
  id: number;
  host: string;
  container: string;
  mode: string; // 'auto' | 'Z' | 'z' | 'ro' | 'none'
}

interface EnvRow {
  id: number;
  key: string;
  value: string;
  description?: string;
  required?: boolean;
}

interface DeployOutcome {
  ok: boolean;
  deployed: boolean;
  crashed: boolean;
  output?: string;
  containers?: DeployedContainerCheck[];
  logs?: string[];
  hints?: string[];
}

function splitImageTag(image: string, fallbackTag: string): { repo: string; tag: string } {
  const clean = image.trim();
  const lastSlash = clean.lastIndexOf('/');
  const lastColon = clean.lastIndexOf(':');
  if (lastColon > lastSlash) {
    return { repo: clean.slice(0, lastColon), tag: clean.slice(lastColon + 1) || fallbackTag || 'latest' };
  }
  return { repo: clean, tag: fallbackTag || 'latest' };
}

function qualifyImageClient(image: string): string {
  const img = image.trim();
  if (img.startsWith('docker.io/dhi/')) return `dhi.io/${img.slice('docker.io/dhi/'.length)}`;
  const first = img.split('/')[0] ?? '';
  const hasRegistry = img.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost');
  if (hasRegistry) return img;
  if (img.startsWith('dhi/')) return `dhi.io/${img.slice(4)}`;
  return img.includes('/') ? `docker.io/${img}` : `docker.io/library/${img}`;
}

function isBindSource(src: string): boolean {
  const s = src.trim();
  return s.startsWith('/') || s === '.' || s === '..' || s.startsWith('./') || s.startsWith('../') || s.startsWith('~/');
}

function isNamedVolume(src: string): boolean {
  const s = src.trim();
  return Boolean(s) && !s.includes('$') && !isBindSource(s);
}

const PROTECTED_EXACT = new Set([
  '/', '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/var',
  '/var/run', '/run', '/proc', '/sys', '/dev', '/boot', '/root', '/home', '/tmp',
]);
const PROTECTED_PREFIXES = ['/etc/', '/usr/', '/bin/', '/sbin/', '/lib/', '/lib64/', '/proc/', '/sys/', '/dev/', '/var/run/', '/run/'];

function isProtectedPath(src: string): boolean {
  const trimmed = src.trim().replace(/\/+$/, '') || '/';
  if (trimmed.endsWith('.sock')) return true;
  if (PROTECTED_EXACT.has(trimmed)) return true;
  return PROTECTED_PREFIXES.some((p) => trimmed.startsWith(p));
}

function formatVolumeSpec(v: VolumeMapping, selinuxEnforcing: boolean): string {
  const host = v.host.trim();
  const container = v.container.trim();
  const mode = (v.mode ?? 'auto').trim();
  let spec = mode && mode !== 'auto' && mode !== 'none' ? `${host}:${container}:${mode}` : `${host}:${container}`;
  if (selinuxEnforcing && mode !== 'none' && isBindSource(host) && !isProtectedPath(host)) {
    const parts = spec.split(':');
    const existing = (parts[2] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!existing.some((o) => o === 'Z' || o === 'z' || o.startsWith('relabel='))) {
      const nextOpts = existing.length > 0 ? `${existing.join(',')},Z` : 'Z';
      spec = `${host}:${container}:${nextOpts}`;
    }
  }
  return spec;
}

function generateSecret(len = 24): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = new Uint8Array(len);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < len; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

const NON_WEB_PORTS = new Set([22, 53, 3306, 5432, 6379, 19132, 22000, 25565, 27017]);

export function buildServiceUrl(hostPort: number, containerPort?: number): string {
  const isHttps = containerPort === 443 || containerPort === 8443 || containerPort === 9443 || hostPort === 443;
  const proto = isHttps ? 'https' : 'http';
  const host = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
  return `${proto}://${host}:${hostPort}`;
}

function findNextFreePort(start: number, proto: string, used: Set<string>): number {
  let candidate = start;
  while (candidate < 65535 && used.has(`${candidate}/${proto}`)) {
    candidate++;
  }
  return candidate;
}

function interpolatePreview(yaml: string, envRows: EnvRow[]): string {
  const map = new Map<string, string>();
  for (const r of envRows) {
    if (r.key.trim()) map.set(r.key.trim(), r.value);
  }
  return yaml.replace(/\$\{([^}]+)\}/g, (_m, expr: string) => {
    const defIdx = expr.indexOf(':-');
    if (defIdx !== -1) {
      const k = expr.slice(0, defIdx).trim();
      const def = expr.slice(defIdx + 2);
      const val = map.get(k);
      return val && val.length > 0 ? val : def;
    }
    return map.get(expr.trim()) ?? '';
  });
}

export function buildComposePreview(payload: DeployPayload, selinuxEnforcing = false): string {
  if (payload.compose_yaml) {
    return payload.compose_yaml;
  }
  const serviceName = sanitizeName(payload.name);
  const service: Record<string, unknown> = {
    image: qualifyImageClient(`${payload.image}:${payload.tag}`),
    container_name: serviceName,
    restart: payload.restart_policy || 'unless-stopped',
  };
  if (payload.ports.length > 0) {
    service.ports = payload.ports.map((p) => `${p.host}:${p.container}/${p.proto || 'tcp'}`);
  }
  const namedVolumes: string[] = [];
  if (payload.volumes.length > 0) {
    service.volumes = payload.volumes.map((v) => {
      if (isNamedVolume(v.host) && !namedVolumes.includes(v.host.trim())) {
        namedVolumes.push(v.host.trim());
      }
      return formatVolumeSpec(v, selinuxEnforcing);
    });
  }
  if (payload.env.length > 0) {
    const envObj: Record<string, string> = {};
    for (const e of payload.env) envObj[e.key] = e.value;
    service.environment = envObj;
  }
  const root: Record<string, unknown> = { services: { [serviceName]: service } };
  if (namedVolumes.length > 0) {
    const volsObj: Record<string, Record<string, never>> = {};
    for (const nv of namedVolumes) volsObj[nv] = {};
    root.volumes = volsObj;
  }
  return stringify(root);
}

export function DeployWizard({
  seed,
  onClose,
  onDeployed,
  onSwitchTemplate,
  catalogApps,
}: {
  seed: DeploySeed;
  onClose: () => void;
  onDeployed?: (payload: DeployPayload) => void;
  onSwitchTemplate?: (app: CatalogApp) => void;
  catalogApps?: CatalogApp[];
}) {
  const toast = useToast();
  const navigate = useNavigate();
  const rowId = useRef(1);
  const initial = useMemo(() => splitImageTag(seed.image, seed.tag ?? 'latest'), [seed.image, seed.tag]);
  const isComposeTemplate = Boolean(seed.compose_yaml);

  const [imageRepo, setImageRepo] = useState(initial.repo);
  const [name, setName] = useState(() => sanitizeName(seed.name || initial.repo.split('/').pop() || 'app'));
  const [engine, setEngine] = useState<Engine>(seed.engine ?? 'podman');
  const [owner, setOwner] = useState(seed.owner ?? 'root');
  const [tag, setTag] = useState(initial.tag);
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([]);
  const [runtimesLoaded, setRuntimesLoaded] = useState(false);
  const [selinuxEnforcing, setSelinuxEnforcing] = useState(false);
  const [boundPorts, setBoundPorts] = useState<Array<{ port: number; proto: string; name: string; engine: string }>>([]);
  const [hostPorts, setHostPorts] = useState<HostPortInfo[]>([]);
  const [portRows, setPortRows] = useState<PortRow[]>(() =>
    (seed.ports ?? []).map((p) => ({
      id: rowId.current++,
      host: String(p.host || ''),
      container: String(p.container || ''),
      proto: p.proto === 'udp' ? 'udp' : 'tcp',
    })),
  );
  const [volumeRows, setVolumeRows] = useState<VolumeRow[]>(() =>
    (seed.volumes ?? []).map((v) => ({
      id: rowId.current++,
      host: v.host,
      container: v.container,
      mode: v.mode || 'auto',
    })),
  );
  const [envRows, setEnvRows] = useState<EnvRow[]>(() =>
    (seed.env ?? []).map((e) => ({
      id: rowId.current++,
      key: e.key,
      value: e.generate === 'secret' && !e.value ? generateSecret(24) : e.value,
      description: e.description,
      required: e.required,
    })),
  );
  const [restartPolicy, setRestartPolicy] = useState(seed.restartPolicy || 'unless-stopped');

  // Auto-inspection state
  const [inspecting, setInspecting] = useState(false);
  const [inspectNote, setInspectNote] = useState<string | null>(null);
  const [suggestedTemplate, setSuggestedTemplate] = useState<CatalogApp | null>(null);
  const autoAppliedRef = useRef(false);

  // Inline docs drawer state
  const [docsOpen, setDocsOpen] = useState(false);
  const [docsLoading, setDocsLoading] = useState(false);
  const [docsContent, setDocsContent] = useState<string | null>(seed.readme ?? null);

  // Streaming deploy state
  const [deploying, setDeploying] = useState(false);
  const [deployPhase, setDeployPhase] = useState<string | null>(null);
  const [deployLogs, setDeployLogs] = useState<string[]>([]);
  const [deployOutcome, setDeployOutcome] = useState<DeployOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      wsRef.current?.close();
    };
  }, []);

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ block: 'end' });
  }, [deployLogs]);

  // Load runtimes, SELinux state, and used container + host ports
  useEffect(() => {
    let cancelled = false;
    api<{
      containers: Array<{ name: string; engine: string; ports: string[] }>;
      runtimes?: RuntimeInfo[];
      selinux_enforcing?: boolean;
      host_ports?: HostPortInfo[];
    }>('/api/containers')
      .then((res) => {
        if (cancelled) return;
        const rts = res.runtimes ?? [];
        setRuntimes(rts);
        setRuntimesLoaded(true);
        setSelinuxEnforcing(Boolean(res.selinux_enforcing));
        setHostPorts(res.host_ports ?? []);

        // Auto-select an actually available engine & owner
        const avail = rts.filter((r) => r.available);
        if (avail.length > 0) {
          const preferred = seed.engine;
          const matchPreferred = preferred ? avail.find((r) => r.engine === preferred) : null;
          const chosen = matchPreferred ?? avail[0];
          setEngine(chosen.engine);
          if (chosen.engine === 'podman') {
            const podmanOwners = avail.filter((r) => r.engine === 'podman').map((r) => r.owner);
            if (!seed.owner || !podmanOwners.includes(seed.owner)) {
              setOwner(podmanOwners.includes('root') ? 'root' : (podmanOwners[0] ?? 'root'));
            }
          }
        }

        const used: Array<{ port: number; proto: string; name: string; engine: string }> = [];
        for (const c of res.containers ?? []) {
          for (const p of c.ports ?? []) {
            const arrow = p.indexOf('->');
            if (arrow === -1) continue;
            const left = p.slice(0, arrow);
            const right = p.slice(arrow + 2);
            const hostPort = Number(left.includes(':') ? left.slice(left.lastIndexOf(':') + 1) : left);
            const proto = (right.split('/')[1] || 'tcp').toLowerCase();
            if (Number.isInteger(hostPort) && hostPort > 0) {
              used.push({ port: hostPort, proto, name: c.name, engine: c.engine });
            }
          }
        }
        setBoundPorts(used);
      })
      .catch(() => {
        if (!cancelled) setRuntimesLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [seed.engine, seed.owner]);

  const usedPortKeys = useMemo(() => {
    const s = new Set<string>();
    for (const b of boundPorts) s.add(`${b.port}/${b.proto}`);
    for (const h of hostPorts) s.add(`${h.port}/${h.proto}`);
    return s;
  }, [boundPorts, hostPorts]);

  // Run OCI / catalog / README auto-inspection for arbitrary images
  const runInspect = useCallback(
    async (repo: string, imgTag: string, forceReplace = false) => {
      const cleanRepo = repo.trim();
      if (!cleanRepo || isComposeTemplate) return;
      setInspecting(true);
      try {
        const res = await api<ImageInspectResult>(
          `/api/appstore/inspect?image=${encodeURIComponent(cleanRepo)}&tag=${encodeURIComponent(imgTag || 'latest')}`,
        );
        if (res.template_id && catalogApps) {
          const tpl = catalogApps.find((a) => a.id === res.template_id && a.compose_yaml);
          if (tpl) setSuggestedTemplate(tpl);
        }
        const notes: string[] = [];
        if ((forceReplace || portRows.length === 0) && res.ports.length > 0) {
          const localUsed = new Set(usedPortKeys);
          const nextRows: PortRow[] = res.ports.map((p) => {
            const proto: 'tcp' | 'udp' = p.proto === 'udp' ? 'udp' : 'tcp';
            let host = p.host;
            if (localUsed.has(`${host}/${proto}`)) {
              host = findNextFreePort(host + 1, proto, localUsed);
            }
            localUsed.add(`${host}/${proto}`);
            return { id: rowId.current++, host: String(host), container: String(p.container), proto };
          });
          setPortRows(nextRows);
          notes.push(`${nextRows.length} port${nextRows.length === 1 ? '' : 's'}`);
        }
        if ((forceReplace || volumeRows.length === 0) && res.volumes.length > 0) {
          const nextVols: VolumeRow[] = res.volumes.map((v) => ({
            id: rowId.current++,
            host: v.host,
            container: v.container,
            mode: v.mode || 'auto',
          }));
          setVolumeRows(nextVols);
          notes.push(`${nextVols.length} volume${nextVols.length === 1 ? '' : 's'}`);
        }
        if ((forceReplace || envRows.length === 0) && res.env.length > 0) {
          const nextEnv: EnvRow[] = res.env.map((e) => ({
            id: rowId.current++,
            key: e.key,
            value: e.generate === 'secret' && !e.value ? generateSecret(24) : e.value,
            description: e.description,
            required: e.required,
          }));
          setEnvRows(nextEnv);
          notes.push(`${nextEnv.length} env var${nextEnv.length === 1 ? '' : 's'}`);
        }
        if (notes.length > 0) {
          const srcLabel =
            res.source.includes('catalog')
              ? 'template defaults'
              : res.source.includes('readme')
                ? 'README hints'
                : 'image config';
          setInspectNote(`Auto-filled ${notes.join(', ')} from ${srcLabel}.`);
        } else if (res.notes) {
          setInspectNote(res.notes);
        }
      } catch {
        // Inspection is best-effort
      } finally {
        setInspecting(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isComposeTemplate, catalogApps, usedPortKeys],
  );

  // Trigger auto-inspection once after runtimes/ports are known for non-template seeds
  useEffect(() => {
    if (autoAppliedRef.current || !runtimesLoaded || seed.skipInspect || seed.customImage || isComposeTemplate) return;
    if ((seed.ports?.length ?? 0) > 0 || (seed.volumes?.length ?? 0) > 0) return;
    autoAppliedRef.current = true;
    void runInspect(imageRepo, tag, false);
  }, [runtimesLoaded, seed.skipInspect, seed.customImage, seed.ports, seed.volumes, isComposeTemplate, imageRepo, tag, runInspect]);

  // Auto-bump conflicting template ports once host/container ports load
  const templatePortBumpedRef = useRef(false);
  useEffect(() => {
    if (!runtimesLoaded || templatePortBumpedRef.current || usedPortKeys.size === 0) return;
    templatePortBumpedRef.current = true;
    if (isComposeTemplate) {
      setEnvRows((rows) =>
        rows.map((r) => {
          if (!r.key.endsWith('_PORT')) return r;
          const num = Number(r.value);
          if (Number.isInteger(num) && num > 0 && usedPortKeys.has(`${num}/tcp`)) {
            return { ...r, value: String(findNextFreePort(num + 1, 'tcp', usedPortKeys)) };
          }
          return r;
        }),
      );
    } else if ((seed.ports?.length ?? 0) > 0) {
      const localUsed = new Set(usedPortKeys);
      setPortRows((rows) =>
        rows.map((r) => {
          const hp = Number(r.host);
          if (Number.isInteger(hp) && hp > 0 && localUsed.has(`${hp}/${r.proto}`)) {
            const next = findNextFreePort(hp + 1, r.proto, localUsed);
            localUsed.add(`${next}/${r.proto}`);
            return { ...r, host: String(next) };
          }
          return r;
        }),
      );
    }
  }, [runtimesLoaded, usedPortKeys, isComposeTemplate, seed.ports]);

  // Lazy load inline README docs when toggled open
  const toggleDocs = async () => {
    const next = !docsOpen;
    setDocsOpen(next);
    const repo = seed.repoForDocs || imageRepo;
    if (!next || docsContent !== null || !repo.trim()) return;
    setDocsLoading(true);
    try {
      const detail = await api<HubRepoDetail>(`/api/appstore/repo?repo=${encodeURIComponent(repo.trim())}`);
      setDocsContent(detail.full_description || detail.description || 'No README available.');
    } catch {
      setDocsContent('README unavailable for this repository.');
    } finally {
      setDocsLoading(false);
    }
  };

  const availableEngines = useMemo(() => {
    const map: Record<Engine, boolean> = { docker: false, podman: false };
    for (const r of runtimes) {
      if (r.available && (r.engine === 'docker' || r.engine === 'podman')) {
        map[r.engine] = true;
      }
    }
    return map;
  }, [runtimes]);

  const ownerOptions = useMemo(() => {
    const list: string[] = [];
    for (const r of runtimes) {
      if (r.engine === 'podman' && r.available && r.owner && !list.includes(r.owner)) {
        list.push(r.owner);
      }
    }
    if (list.length === 0) list.push('root');
    return list;
  }, [runtimes]);

  // Cross-engine + host port conflict detection
  const portConflicts = useMemo(() => {
    const warnings: Array<{ rowIndex: number; hostPort: number; proto: 'tcp' | 'udp'; message: string; suggested: number }> = [];
    for (let i = 0; i < portRows.length; i++) {
      const row = portRows[i];
      const hp = Number(row.host);
      if (!Number.isInteger(hp) || hp <= 0) continue;
      const hit = boundPorts.find((b) => b.port === hp && b.proto === row.proto);
      const hostHit = hostPorts.find((h) => h.port === hp && h.proto === row.proto);
      if (hit) {
        warnings.push({
          rowIndex: i,
          hostPort: hp,
          proto: row.proto,
          message: `Port ${hp}/${row.proto} is already bound by "${hit.name}" (${hit.engine}).`,
          suggested: findNextFreePort(hp + 1, row.proto, usedPortKeys),
        });
      } else if (hostHit) {
        warnings.push({
          rowIndex: i,
          hostPort: hp,
          proto: row.proto,
          message: `Port ${hp}/${row.proto} is already in use on the host.`,
          suggested: findNextFreePort(hp + 1, row.proto, usedPortKeys),
        });
      } else if (hp < 1024 && engine === 'podman' && owner !== 'root') {
        warnings.push({
          rowIndex: i,
          hostPort: hp,
          proto: row.proto,
          message: `Port ${hp}/${row.proto} is privileged (<1024) and may fail for rootless Podman.`,
          suggested: findNextFreePort(hp === 80 ? 8080 : hp === 443 ? 8443 : 8000 + hp, row.proto, usedPortKeys),
        });
      }
    }
    return warnings;
  }, [portRows, boundPorts, hostPorts, usedPortKeys, engine, owner]);

  const { payload, validationError } = useMemo((): {
    payload: DeployPayload;
    validationError: string | null;
  } => {
    const cleanName = sanitizeName(name);
    if (!cleanName) return { payload: null as unknown as DeployPayload, validationError: 'Container / stack name is required.' };
    if (!isComposeTemplate) {
      if (!imageRepo.trim()) return { payload: null as unknown as DeployPayload, validationError: 'Image repository is required.' };
      if (!tag.trim()) return { payload: null as unknown as DeployPayload, validationError: 'Image tag is required.' };
    }

    const ports: PortMapping[] = [];
    for (const row of portRows) {
      if (!row.host.trim() && !row.container.trim()) continue;
      const host = Number(row.host);
      const container = Number(row.container);
      if (!Number.isInteger(host) || host < 1 || host > 65535 || !Number.isInteger(container) || container < 1 || container > 65535) {
        return {
          payload: null as unknown as DeployPayload,
          validationError: 'Ports must be whole numbers between 1 and 65535.',
        };
      }
      ports.push({ host, container, proto: row.proto });
    }
    const volumes: VolumeMapping[] = [];
    for (const row of volumeRows) {
      if (!row.host.trim() && !row.container.trim()) continue;
      if (!row.host.trim() || !row.container.trim()) {
        return {
          payload: null as unknown as DeployPayload,
          validationError: 'Each volume needs both a host path and a container path.',
        };
      }
      volumes.push({
        host: row.host.trim(),
        container: row.container.trim(),
        ...(row.mode && row.mode !== 'auto' ? { mode: row.mode } : {}),
      });
    }
    const env: { key: string; value: string }[] = [];
    for (const row of envRows) {
      if (!row.key.trim() && !row.value.trim()) continue;
      if (!row.key.trim()) {
        return { payload: null as unknown as DeployPayload, validationError: 'Environment variables need a key.' };
      }
      env.push({ key: row.key.trim(), value: row.value });
    }

    const envFileStr = isComposeTemplate
      ? env.map((e) => `${e.key}=${e.value}`).join('\n') + '\n'
      : undefined;

    return {
      payload: {
        name: cleanName,
        image: imageRepo.trim() || seed.image,
        tag: tag.trim() || 'latest',
        engine,
        owner: engine === 'podman' ? owner.trim() || 'root' : null,
        ports,
        volumes,
        env,
        restart_policy: restartPolicy,
        ...(seed.compose_yaml ? { compose_yaml: seed.compose_yaml, env_file: envFileStr } : {}),
      },
      validationError: null,
    };
  }, [name, imageRepo, tag, portRows, volumeRows, envRows, engine, owner, restartPolicy, isComposeTemplate, seed.compose_yaml, seed.image]);

  const preview = useMemo(() => {
    if (isComposeTemplate && seed.compose_yaml) {
      return interpolatePreview(seed.compose_yaml, envRows);
    }
    if (validationError) {
      return stringify({
        services: {
          [sanitizeName(name) || 'app']: {
            image: qualifyImageClient(`${imageRepo || 'image'}:${tag || 'latest'}`),
            restart: restartPolicy,
          },
        },
      });
    }
    return buildComposePreview(payload, selinuxEnforcing);
  }, [isComposeTemplate, seed.compose_yaml, envRows, validationError, payload, name, imageRepo, tag, restartPolicy, selinuxEnforcing]);

  // Published web URLs after a successful deploy
  const webLinks = useMemo(() => {
    const links: Array<{ label: string; url: string }> = [];
    const seen = new Set<string>();
    const addPort = (hp: number, cp?: number) => {
      if (!Number.isInteger(hp) || hp <= 0 || NON_WEB_PORTS.has(cp ?? hp)) return;
      const url = buildServiceUrl(hp, cp);
      if (seen.has(url)) return;
      seen.add(url);
      links.push({ label: `Open :${hp}`, url });
    };
    if (deployOutcome?.containers) {
      for (const c of deployOutcome.containers) {
        for (const p of c.ports ?? []) {
          const arrow = p.indexOf('->');
          if (arrow === -1) continue;
          const left = p.slice(0, arrow);
          const right = p.slice(arrow + 2);
          const proto = (right.split('/')[1] || 'tcp').toLowerCase();
          if (proto !== 'tcp') continue;
          const hp = Number(left.includes(':') ? left.slice(left.lastIndexOf(':') + 1) : left);
          const cp = Number(right.split('/')[0]);
          addPort(hp, cp);
        }
      }
    }
    if (links.length === 0 && seed.web_port) {
      const envPort = envRows.find((r) => r.key.endsWith('_PORT'));
      const hp = envPort ? Number(envPort.value) : seed.web_port;
      if (Number.isInteger(hp) && hp > 0) addPort(hp, seed.web_port);
    }
    return links;
  }, [deployOutcome, seed.web_port, envRows]);

  const handleDeploy = async () => {
    if (validationError) {
      setError(validationError);
      return;
    }
    setError(null);
    setDeployOutcome(null);
    setDeployLogs([]);
    setDeployPhase('Preparing stack…');
    setDeploying(true);

    try {
      const startRes = await api<{ job_id: string; name: string }>('/api/appstore/deploy/start', {
        method: 'POST',
        body: payload,
      });

      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProto}//${window.location.host}/api/ws/deploy/${encodeURIComponent(startRes.job_id)}`;

      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (outcome: DeployOutcome) => {
          if (settled) return;
          settled = true;
          setDeployOutcome(outcome);
          setDeploying(false);
          if (outcome.ok && !outcome.crashed) {
            toast.success(`Deployed ${payload.name}`, `${payload.engine} · running`);
          } else if (outcome.crashed) {
            toast.error(`${payload.name} crashed on startup`, outcome.hints?.[0] || 'Inspect logs below');
          } else {
            toast.error('Deployment failed', outcome.output?.slice(0, 140) || 'Check output below');
          }
          resolve();
        };

        try {
          const ws = new WebSocket(wsUrl);
          wsRef.current = ws;
          ws.onmessage = (ev) => {
            try {
              const msg = JSON.parse(String(ev.data)) as {
                type?: string;
                message?: string;
                line?: string;
                ok?: boolean;
                deployed?: boolean;
                crashed?: boolean;
                output?: string;
                error?: string;
                containers?: DeployedContainerCheck[];
                logs?: string[];
                hints?: string[];
              };
              if (msg.type === 'phase' && msg.message) {
                setDeployPhase(msg.message);
              } else if (msg.type === 'log' && msg.line) {
                setDeployLogs((prev) => [...prev.slice(-200), msg.line!]);
              } else if (msg.type === 'done') {
                finish({
                  ok: Boolean(msg.ok),
                  deployed: Boolean(msg.deployed),
                  crashed: Boolean(msg.crashed),
                  output: msg.output || msg.error,
                  containers: msg.containers,
                  logs: msg.logs,
                  hints: msg.hints,
                });
              }
            } catch {
              // ignore malformed frame
            }
          };
          ws.onerror = () => {
            if (!settled) {
              finish({
                ok: false,
                deployed: false,
                crashed: false,
                output: 'Lost live connection while deploying. Check Containers & Stacks to see current state.',
              });
            }
          };
          ws.onclose = () => {
            if (!settled) {
              finish({
                ok: false,
                deployed: false,
                crashed: false,
                output: 'Deploy stream closed before completion. Check Containers & Stacks.',
              });
            }
          };
        } catch (err) {
          finish({ ok: false, deployed: false, crashed: false, output: getErrorMessage(err) });
        }
      });
    } catch (err) {
      setError(getErrorMessage(err));
      setDeploying(false);
    }
  };

  const inProgressOrResult = deploying || deployOutcome !== null;

  return (
    <Modal
      open
      onClose={deploying ? () => {} : onClose}
      title={seed.customImage ? 'Deploy custom image' : `Deploy ${seed.name}`}
      icon={Rocket}
      size="xl"
      footer={
        inProgressOrResult ? (
          deploying ? undefined : deployOutcome?.ok && !deployOutcome.crashed ? (
            <>
              <Button variant="ghost" onClick={onClose}>
                Close
              </Button>
              {webLinks.slice(0, 2).map((link) => (
                <a
                  key={link.url}
                  href={link.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-8 items-center gap-1.5 border border-[#2563eb]/60 bg-[#2563eb]/15 px-3 text-xs font-medium text-[#93c5fd] transition-colors hover:bg-[#2563eb]/25 hover:text-white"
                >
                  <ExternalLink className="size-3.5" />
                  {link.label}
                </a>
              ))}
              <Button
                variant="primary"
                onClick={() => {
                  onDeployed?.(payload);
                  onClose();
                }}
              >
                View in Containers
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setDeployOutcome(null);
                  setDeployLogs([]);
                }}
              >
                Back to form
              </Button>
              {deployOutcome?.deployed && (
                <Button
                  variant="secondary"
                  icon={Wrench}
                  onClick={() => {
                    onClose();
                    navigate(`/containers?tab=stacks&stack=${encodeURIComponent(payload.name)}`);
                  }}
                >
                  Edit stack
                </Button>
              )}
              <Button variant="primary" icon={RefreshCw} onClick={() => void handleDeploy()}>
                Retry
              </Button>
            </>
          )
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={Rocket}
              onClick={() => void handleDeploy()}
              disabled={Boolean(validationError) || (runtimesLoaded && !availableEngines[engine])}
            >
              Deploy
            </Button>
          </>
        )
      }
    >
      {inProgressOrResult ? (
        <div className="space-y-4">
          {deploying && (
            <div className="flex items-center gap-3 border border-white/[0.1] bg-[#0a0a0a] px-3.5 py-3">
              <Spinner className="size-4 text-[#60a5fa]" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-white">{deployPhase || 'Deploying…'}</p>
                <p className="mt-0.5 text-[11px] text-[#8c8c8c]">
                  {isComposeTemplate ? `Multi-service stack · ${payload.name}` : `${payload.image}:${payload.tag}`}
                </p>
              </div>
            </div>
          )}

          {deployOutcome && deployOutcome.ok && !deployOutcome.crashed && (
            <div className="border border-[#4cc38a]/30 bg-[#4cc38a]/[0.07] p-3.5">
              <div className="flex items-start gap-2.5">
                <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-[#7de0b0]" />
                <div className="min-w-0 flex-1 space-y-2">
                  <p className="text-xs font-medium text-[#7de0b0]">
                    {payload.name} is running and passed startup verification.
                  </p>
                  {deployOutcome.containers && deployOutcome.containers.length > 0 && (
                    <div className="space-y-1 font-mono text-[11px] text-[#d4d4d4]">
                      {deployOutcome.containers.map((c) => (
                        <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-1">
                          <span>{c.name}</span>
                          <span className="text-[#8c8c8c]">{c.status}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {webLinks.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      {webLinks.map((link) => (
                        <a
                          key={link.url}
                          href={link.url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-xs text-[#60a5fa] hover:underline"
                        >
                          <ExternalLink className="size-3" />
                          {link.url}
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {deployOutcome && (!deployOutcome.ok || deployOutcome.crashed) && (
            <div className="space-y-3">
              <Notice tone="rose">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="font-medium">
                      {deployOutcome.crashed
                        ? `${payload.name} started but crashed during startup verification.`
                        : `Failed to start ${payload.name}.`}
                    </p>
                    {deployOutcome.containers
                      ?.filter((c) => c.crashed)
                      .map((c) => (
                        <p key={c.id} className="font-mono text-[11px]">
                          {c.name}: {c.status}
                          {c.exit_code ? ` (exit ${c.exit_code})` : ''}
                          {c.restart_count > 0 ? ` · ${c.restart_count} restart(s)` : ''}
                        </p>
                      ))}
                  </div>
                </div>
              </Notice>

              {deployOutcome.hints && deployOutcome.hints.length > 0 && (
                <Notice tone="amber">
                  <div className="space-y-1">
                    {deployOutcome.hints.map((h, i) => (
                      <div key={i}>{h}</div>
                    ))}
                  </div>
                </Notice>
              )}

              {deployOutcome.logs && deployOutcome.logs.length > 0 && (
                <div>
                  <span className="label">Container startup logs</span>
                  <pre className="code-panel max-h-60 overflow-auto p-3 font-mono text-[11px] leading-relaxed text-[#f59ea0]">
                    {deployOutcome.logs.join('\n')}
                  </pre>
                </div>
              )}

              {deployOutcome.output && (!deployOutcome.logs || deployOutcome.logs.length === 0) && (
                <div>
                  <span className="label">Engine output</span>
                  <pre className="code-panel max-h-60 overflow-auto p-3 font-mono text-[11px] leading-relaxed text-[#f59ea0]">
                    {deployOutcome.output}
                  </pre>
                </div>
              )}
            </div>
          )}

          {deployLogs.length > 0 && (
            <div>
              <span className="label">Deploy progress</span>
              <pre className="code-panel max-h-48 overflow-auto p-3 font-mono text-[11px] leading-relaxed text-[#b3b3b3]">
                {deployLogs.join('\n')}
                <div ref={logEndRef} />
              </pre>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-5">
          {seed.description && (
            <div className="flex items-start justify-between gap-3 border border-white/[0.08] bg-white/[0.025] px-3.5 py-2.5 text-xs text-[#b3b3b3]">
              <div className="min-w-0 flex-1 space-y-1">
                <div>{seed.description}</div>
                {seed.sourceUrl && (
                  <a
                    href={seed.sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] text-[#60a5fa] hover:underline"
                  >
                    {seed.sourceUrl}
                    <ExternalLink className="size-2.5" />
                  </a>
                )}
              </div>
              {(seed.readme || (!seed.customImage && !isComposeTemplate)) && (
                <Button
                  variant="ghost"
                  size="xs"
                  icon={BookOpen}
                  onClick={() => void toggleDocs()}
                >
                  README
                  {docsOpen ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
                </Button>
              )}
            </div>
          )}

          {docsOpen && (
            <div className="max-h-64 overflow-y-auto border border-white/[0.1] bg-[#0a0a0a] p-3.5">
              {docsLoading ? (
                <div className="flex items-center gap-2 text-xs text-[#8c8c8c]">
                  <Spinner className="size-3.5" />
                  Loading README…
                </div>
              ) : (
                <MarkdownView content={docsContent ?? ''} />
              )}
            </div>
          )}

          {suggestedTemplate && onSwitchTemplate && (
            <Notice tone="amber">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  A verified multi-service template is available for <strong>{suggestedTemplate.name}</strong> (includes required database/cache services).
                </span>
                <Button
                  size="xs"
                  variant="primary"
                  icon={Layers}
                  onClick={() => onSwitchTemplate(suggestedTemplate)}
                >
                  Use verified template
                </Button>
              </div>
            </Notice>
          )}

          {seed.notes && (
            <div className="border border-white/[0.08] bg-[#0a0a0a] px-3.5 py-2 text-xs text-[#b3b3b3]">
              {seed.notes}
            </div>
          )}

          {seed.customImage && (
            <Field
              label="Image reference"
              htmlFor="deploy-image"
              hint="Supports Docker Hub, ghcr.io/..., lscr.io/..., quay.io/..."
            >
              <div className="flex items-center gap-1.5">
                <input
                  id="deploy-image"
                  className="input mono flex-1"
                  value={imageRepo}
                  onChange={(e) => {
                    const val = e.target.value;
                    const parsed = splitImageTag(val, tag);
                    setImageRepo(parsed.repo);
                    if (val.includes(':') && val.lastIndexOf(':') > val.lastIndexOf('/')) {
                      setTag(parsed.tag);
                    }
                    const slug = sanitizeName(parsed.repo.split('/').pop() || '');
                    if (slug && (!name || name === 'app' || name === sanitizeName(imageRepo.split('/').pop() || ''))) {
                      setName(slug);
                    }
                  }}
                  placeholder="ghcr.io/home-assistant/home-assistant"
                />
                <Button
                  variant="secondary"
                  size="sm"
                  icon={Sparkles}
                  loading={inspecting}
                  disabled={!imageRepo.trim()}
                  onClick={() => void runInspect(imageRepo, tag, true)}
                >
                  Inspect
                </Button>
              </div>
            </Field>
          )}

          {/* Name + Tag */}
          <div className={isComposeTemplate ? '' : 'grid gap-4 sm:grid-cols-2'}>
            <Field label={isComposeTemplate ? 'Stack name' : 'Container / stack name'} htmlFor="deploy-name">
              <input
                id="deploy-name"
                className="input mono"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="my-app"
              />
            </Field>
            {!isComposeTemplate && (
              <Field label="Image tag" htmlFor="deploy-tag" hint={`Repository: ${hubRepoForTags(imageRepo)}`}>
                <TagPicker
                  repo={imageRepo}
                  value={tag}
                  onChange={(nextTag) => setTag(nextTag)}
                  id="deploy-tag"
                />
              </Field>
            )}
          </div>

          {inspecting && (
            <div className="flex items-center gap-2 text-xs text-[#8c8c8c]">
              <Spinner className="size-3.5" />
              Inspecting image ports, volumes &amp; environment…
            </div>
          )}
          {!inspecting && inspectNote && (
            <div className="flex items-center gap-2 text-xs text-[#60a5fa]">
              <Sparkles className="size-3.5 shrink-0" />
              <span>{inspectNote}</span>
            </div>
          )}

          {/* Engine picker */}
          <div>
            <span className="label">Container engine</span>
            <div className="grid gap-2.5 sm:grid-cols-2">
              {(['podman', 'docker'] as Engine[]).map((eng) => {
                const active = engine === eng;
                const isAvailable = !runtimesLoaded || availableEngines[eng];
                return (
                  <button
                    key={eng}
                    type="button"
                    onClick={() => isAvailable && setEngine(eng)}
                    disabled={!isAvailable}
                    className={classNames(
                      'flex items-start gap-3 border p-3 text-left transition-[background-color,border-color,color,opacity] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                      !isAvailable
                        ? 'cursor-not-allowed border-white/[0.05] bg-[#0a0a0a] opacity-45'
                        : active
                          ? 'border-white/[0.24] bg-[#1a1a1a]'
                          : 'border-white/[0.09] bg-white/[0.02] hover:border-white/[0.18] hover:bg-white/[0.04]',
                    )}
                  >
                    {eng === 'podman' ? (
                      <Container className="mt-0.5 size-4 shrink-0 text-[#b3b3b3]" />
                    ) : (
                      <Server className="mt-0.5 size-4 shrink-0 text-[#b3b3b3]" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-medium capitalize text-[#ffffff]">{eng}</span>
                        {!isAvailable ? (
                          <span className="text-[11px] text-[#8c8c8c]">Not installed</span>
                        ) : active ? (
                          <Check className="size-4 text-[#60a5fa]" />
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-xs text-[#8c8c8c]">
                        {eng === 'podman' ? 'Rootful or rootless, per Linux user' : 'Docker Engine socket'}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Linux owner */}
          {engine === 'podman' ? (
            <Field
              label="Target Linux owner"
              htmlFor="deploy-owner"
              hint="root = rootful · user = rootless"
            >
              <select
                id="deploy-owner"
                className="input mono"
                value={owner}
                onChange={(e) => setOwner(e.target.value)}
              >
                {ownerOptions.map((o) => (
                  <option key={o} value={o}>
                    {o === 'root' ? 'root (rootful)' : `${o} (rootless)`}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <div className="border border-white/[0.07] bg-white/[0.02] px-3.5 py-2.5 text-xs text-[#8c8c8c]">
              Docker deploys run through the system Docker socket as <span className="font-mono text-[#d4d4d4]">root</span>.
            </div>
          )}

          {/* Ports (single-container deploys) */}
          {!isComposeTemplate && (
            <div>
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-medium text-[#d4d4d4]">Ports</span>
                <Button
                  size="xs"
                  variant="secondary"
                  icon={Plus}
                  onClick={() =>
                    setPortRows((rows) => [...rows, { id: rowId.current++, host: '', container: '', proto: 'tcp' }])
                  }
                >
                  Add port
                </Button>
              </div>
              {portRows.length === 0 ? (
                <p className="border border-dashed border-white/[0.08] px-3 py-2.5 text-xs text-[#8c8c8c]">
                  No published ports
                </p>
              ) : (
                <div className="space-y-1.5">
                  <div className="grid grid-cols-[1fr_1fr_72px_32px] gap-1.5 px-0.5 text-[11px] text-[#8c8c8c]">
                    <span>Host</span>
                    <span>Container</span>
                    <span>Proto</span>
                    <span />
                  </div>
                  {portRows.map((row, i) => (
                    <div key={row.id} className="flex items-center gap-1.5">
                      <input
                        className="input mono h-8 min-w-0 flex-1 px-2 text-xs"
                        placeholder="Host port"
                        inputMode="numeric"
                        value={row.host}
                        onChange={(e) =>
                          setPortRows((rows) =>
                            rows.map((r, idx) => (idx === i ? { ...r, host: e.target.value.replace(/[^\d]/g, '') } : r)),
                          )
                        }
                        aria-label="Host port"
                      />
                      <span aria-hidden="true" className="shrink-0 text-[#8c8c8c]">→</span>
                      <input
                        className="input mono h-8 min-w-0 flex-1 px-2 text-xs"
                        placeholder="Container port"
                        inputMode="numeric"
                        value={row.container}
                        onChange={(e) =>
                          setPortRows((rows) =>
                            rows.map((r, idx) =>
                              idx === i ? { ...r, container: e.target.value.replace(/[^\d]/g, '') } : r,
                            ),
                          )
                        }
                        aria-label="Container port"
                      />
                      <select
                        className="input mono h-8 w-[72px] shrink-0 px-2 text-xs"
                        value={row.proto}
                        onChange={(e) =>
                          setPortRows((rows) =>
                            rows.map((r, idx) =>
                              idx === i ? { ...r, proto: e.target.value === 'udp' ? 'udp' : 'tcp' } : r,
                            ),
                          )
                        }
                        aria-label="Protocol"
                      >
                        <option value="tcp">tcp</option>
                        <option value="udp">udp</option>
                      </select>
                      <IconButton
                        label="Remove port"
                        icon={X}
                        tone="danger"
                        onClick={() => setPortRows((rows) => rows.filter((_, idx) => idx !== i))}
                      />
                    </div>
                  ))}
                </div>
              )}
              {portConflicts.length > 0 && (
                <Notice tone="amber" className="mt-2">
                  <div className="space-y-1.5">
                    {portConflicts.map((w, i) => (
                      <div key={i} className="flex flex-wrap items-center justify-between gap-2">
                        <span>{w.message}</span>
                        <Button
                          size="xs"
                          variant="secondary"
                          onClick={() =>
                            setPortRows((rows) =>
                              rows.map((r, idx) => (idx === w.rowIndex ? { ...r, host: String(w.suggested) } : r)),
                            )
                          }
                        >
                          Use {w.suggested}
                        </Button>
                      </div>
                    ))}
                  </div>
                </Notice>
              )}
            </div>
          )}

          {/* Volumes (single-container deploys) */}
          {!isComposeTemplate && (
            <div>
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-[#d4d4d4]">Volumes</span>
                  {selinuxEnforcing && (
                    <span className="text-[11px] text-[#8c8c8c]">SELinux enforcing · :Z auto-applied</span>
                  )}
                </div>
                <Button
                  size="xs"
                  variant="secondary"
                  icon={Plus}
                  onClick={() =>
                    setVolumeRows((rows) => [...rows, { id: rowId.current++, host: '', container: '', mode: 'auto' }])
                  }
                >
                  Add volume
                </Button>
              </div>
              {volumeRows.length === 0 ? (
                <p className="border border-dashed border-white/[0.08] px-3 py-2.5 text-xs text-[#8c8c8c]">
                  No mounted volumes
                </p>
              ) : (
                <div className="space-y-1.5">
                  {volumeRows.map((row, i) => (
                    <div key={row.id} className="flex items-center gap-1.5">
                      <input
                        className="input mono h-8 min-w-0 flex-1 px-2 text-xs"
                        placeholder="/host/path or volume_name"
                        value={row.host}
                        onChange={(e) =>
                          setVolumeRows((rows) => rows.map((r, idx) => (idx === i ? { ...r, host: e.target.value } : r)))
                        }
                        aria-label="Host path"
                      />
                      <span className="shrink-0 text-[#8c8c8c]">→</span>
                      <input
                        className="input mono h-8 min-w-0 flex-1 px-2 text-xs"
                        placeholder="/container/path"
                        value={row.container}
                        onChange={(e) =>
                          setVolumeRows((rows) =>
                            rows.map((r, idx) => (idx === i ? { ...r, container: e.target.value } : r)),
                          )
                        }
                        aria-label="Container path"
                      />
                      <select
                        className="input mono h-8 w-[76px] shrink-0 px-1.5 text-xs"
                        value={row.mode}
                        onChange={(e) =>
                          setVolumeRows((rows) => rows.map((r, idx) => (idx === i ? { ...r, mode: e.target.value } : r)))
                        }
                        aria-label="Volume mode"
                        title="Mount option (:Z private SELinux, :z shared SELinux, :ro read-only)"
                      >
                        <option value="auto">auto</option>
                        <option value="Z">:Z</option>
                        <option value="z">:z</option>
                        <option value="ro">:ro</option>
                        <option value="none">none</option>
                      </select>
                      <IconButton
                        label="Remove volume"
                        icon={X}
                        tone="danger"
                        onClick={() => setVolumeRows((rows) => rows.filter((_, idx) => idx !== i))}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Environment variables (or .env stack config) */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-[#d4d4d4]">
                {isComposeTemplate ? 'Stack configuration (.env)' : 'Environment variables'}
              </span>
              <Button
                size="xs"
                variant="secondary"
                icon={Plus}
                onClick={() => setEnvRows((rows) => [...rows, { id: rowId.current++, key: '', value: '' }])}
              >
                Add variable
              </Button>
            </div>
            {envRows.length === 0 ? (
              <p className="border border-dashed border-white/[0.08] px-3 py-2.5 text-xs text-[#8c8c8c]">
                No environment variables
              </p>
            ) : (
              <div className="space-y-1.5">
                {envRows.map((row, i) => (
                  <div key={row.id}>
                    <div className="flex items-center gap-1.5">
                      <input
                        className="input mono h-8 min-w-0 flex-1 px-2 text-xs"
                        placeholder="KEY"
                        value={row.key}
                        onChange={(e) =>
                          setEnvRows((rows) => rows.map((r, idx) => (idx === i ? { ...r, key: e.target.value } : r)))
                        }
                        aria-label="Environment key"
                      />
                      <span className="shrink-0 text-[#8c8c8c]">=</span>
                      <input
                        className="input mono h-8 min-w-0 flex-[1.6] px-2 text-xs"
                        placeholder={row.required ? 'required value' : 'value'}
                        value={row.value}
                        onChange={(e) =>
                          setEnvRows((rows) => rows.map((r, idx) => (idx === i ? { ...r, value: e.target.value } : r)))
                        }
                        aria-label="Environment value"
                      />
                      <IconButton
                        label="Remove variable"
                        icon={X}
                        tone="danger"
                        onClick={() => setEnvRows((rows) => rows.filter((_, idx) => idx !== i))}
                      />
                    </div>
                    {row.description && (
                      <p className="mt-0.5 pl-1 text-[11px] text-[#8c8c8c]">{row.description}</p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Restart policy (single-container deploys) */}
          {!isComposeTemplate && (
            <Field label="Restart policy" htmlFor="deploy-restart">
              <select
                id="deploy-restart"
                className="input"
                value={restartPolicy}
                onChange={(e) => setRestartPolicy(e.target.value)}
              >
                <option value="unless-stopped">unless-stopped (recommended)</option>
                <option value="always">always</option>
                <option value="on-failure">on-failure</option>
                <option value="no">no</option>
              </select>
            </Field>
          )}

          {/* Compose preview */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-[#d4d4d4]">Live compose.yaml preview</span>
              <CopyButton text={preview} label="Copy" size="xs" variant="secondary" />
            </div>
            <pre className="code-panel max-h-64 overflow-auto p-3.5">{preview}</pre>
          </div>

          {error && <Notice tone="rose">{error}</Notice>}
        </div>
      )}
    </Modal>
  );
}
