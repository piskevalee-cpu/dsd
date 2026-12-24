import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Activity,
  BadgeCheck,
  BarChart3,
  BookOpen,
  Box,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Download,
  ExternalLink,
  FileText,
  Film,
  Gamepad2,
  Globe,
  Home,
  Image as ImageIcon,
  Layers,
  Link2,
  Lock,
  Plus,
  RefreshCw,
  Rocket,
  Search,
  Server,
  SlidersHorizontal,
  Shield,
  ShieldCheck,
  Star,
  Ticket,
  X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { api, getErrorMessage } from '../lib/api';
import { classNames, formatCompact, formatRelative, sanitizeName } from '../lib/format';
import type { CatalogApp, GitHubResolveResult, HubRepoDetail, HubSearchResult } from '../types';
import {
  Badge,
  Button,
  Card,
  Drawer,
  EmptyState,
  Field,
  IconButton,
  Modal,
  Notice,
  PageHeader,
  Skeleton,
  Tabs,
} from '../components/ui';
import { DeployWizard, type DeploySeed } from '../components/DeployWizard';
import { MarkdownView } from '../components/MarkdownView';

const HUB_CATEGORIES = [
  { id: 'All', label: 'All' },
  { id: 'Databases & Storage', label: 'Databases' },
  { id: 'Web servers', label: 'Web Servers' },
  { id: 'Monitoring & Observability', label: 'Monitoring' },
  { id: 'Networking', label: 'Networking' },
  { id: 'Security', label: 'Security' },
  { id: 'DevOps', label: 'DevOps' },
  { id: 'Messaging Services', label: 'Messaging' },
  { id: 'Analytics', label: 'Analytics' },
];

const TEMPLATE_ICONS: Record<string, LucideIcon> = {
  cloud: Cloud,
  gamepad: Gamepad2,
  image: ImageIcon,
  home: Home,
  film: Film,
  lock: Lock,
  shield: Shield,
  activity: Activity,
  globe: Globe,
  server: Server,
  refresh: RefreshCw,
  chart: BarChart3,
  box: Box,
  ticket: Ticket,
  file: FileText,
};

const HUB_CLIENT_CACHE_TTL_MS = 5 * 60 * 1000;
const HUB_CLIENT_CACHE_MAX = 64;
const hubSearchClientCache = new Map<string, { results: HubSearchResult[]; total: number; at: number }>();
const hubRepoClientCache = new Map<string, { detail: HubRepoDetail; at: number }>();

function cacheSetBounded<V>(map: Map<string, V>, key: string, val: V) {
  if (map.size >= HUB_CLIENT_CACHE_MAX && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

const RepoLogo = memo(function RepoLogo({ logoUrl, name }: { logoUrl?: string | null; name: string }) {
  const [broken, setBroken] = useState(false);
  const short = name.split('/').pop() ?? name;
  const initials = short.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase() || 'DH';

  if (logoUrl && !broken) {
    return (
      <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden border border-white/[0.08] bg-white/[0.95] p-1">
        <img
          src={logoUrl}
          alt={name}
          width={32}
          height={32}
          loading="lazy"
          decoding="async"
          className="size-full object-contain"
          onError={() => setBroken(true)}
        />
      </div>
    );
  }

  return (
    <div className="flex size-10 shrink-0 items-center justify-center border border-white/[0.08] bg-[#1a1a1a] font-mono text-xs font-medium text-[#b3b3b3]">
      {initials}
    </div>
  );
});

const RepoCard = memo(function RepoCard({
  item,
  onDetails,
  onInstall,
}: {
  item: HubSearchResult;
  onDetails: (item: HubSearchResult) => void;
  onInstall: (item: HubSearchResult) => void;
}) {
  return (
    <Card
      className="card-hover cv-auto flex cursor-pointer flex-col p-3.5 sm:p-4"
      onClick={() => onDetails(item)}
      title={item.name}
    >
      <div className="flex items-start gap-3">
        <RepoLogo logoUrl={item.logo_url} name={item.name} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h3 className="truncate font-mono text-[13px] font-medium text-[#ffffff]" title={item.name}>
              {item.name}
            </h3>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {item.is_official && <Badge tone="cyan">Official</Badge>}
            {!item.is_official && item.is_verified && <Badge tone="zinc">Verified</Badge>}
            {!item.is_official && !item.is_verified && item.is_open_source && (
              <Badge tone="zinc">Open Source</Badge>
            )}
            {item.categories?.[0] && (
              <span className="truncate text-[11px] text-[#8c8c8c]">{item.categories[0]}</span>
            )}
          </div>
        </div>
      </div>

      <p className="mt-3 line-clamp-2 text-xs leading-relaxed text-[#b3b3b3] max-sm:line-clamp-1">
        {item.description || 'No description provided'}
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-[#8c8c8c]">
        <span className="inline-flex items-center gap-1">
          <Download className="size-3" />
          {item.pull_count_label || formatCompact(item.pull_count)}
        </span>
        <span className="inline-flex items-center gap-1">
          <Star className="size-3" />
          {formatCompact(item.star_count)}
        </span>
        {item.architectures && item.architectures.length > 0 && (
          <span className="truncate text-[#8c8c8c] max-sm:hidden">
            {item.architectures.slice(0, 3).join(', ')}
          </span>
        )}
      </div>

      <div className="mt-auto flex items-center justify-between gap-2 border-t border-white/[0.08] pt-3">
        <Button
          variant="ghost"
          size="xs"
          icon={BookOpen}
          onClick={(e) => {
            e.stopPropagation();
            onDetails(item);
          }}
        >
          Details
        </Button>
        <Button
          variant="primary"
          size="xs"
          icon={Rocket}
          onClick={(e) => {
            e.stopPropagation();
            onInstall(item);
          }}
        >
          Install
        </Button>
      </div>
    </Card>
  );
});

const TemplateCard = memo(function TemplateCard({
  app,
  onInstall,
}: {
  app: CatalogApp;
  onInstall: (app: CatalogApp) => void;
}) {
  const Icon = TEMPLATE_ICONS[app.icon] ?? Box;
  const isStack = Boolean(app.compose_yaml);
  return (
    <Card className="card-hover cv-auto flex h-full flex-col p-3.5 sm:p-4">
      <div className="flex items-start gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center border border-white/[0.09] bg-[#1a1a1a] text-[#d4d4d4]">
          <Icon className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[13px] font-medium text-[#ffffff]" title={app.name}>
            {app.name}
          </h3>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Badge tone="cyan">Template</Badge>
            {isStack && <Badge tone="zinc">Multi-service</Badge>}
            <span className="truncate text-[11px] text-[#8c8c8c]">{app.category}</span>
          </div>
        </div>
      </div>

      <p className="mt-3 line-clamp-2 text-xs leading-relaxed text-[#b3b3b3] max-sm:line-clamp-1">
        {app.tagline}
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-[#8c8c8c]">
        <span className="truncate" title={`${app.image}:${app.tag}`}>
          {app.image}:{app.tag}
        </span>
      </div>

      <div className="mt-auto flex items-center justify-between gap-2 border-t border-white/[0.08] pt-3">
        <span className="font-mono text-[11px] text-[#8c8c8c]">
          {app.web_port ? `:${app.web_port}` : app.ports[0] ? `:${app.ports[0].host}` : 'Stack'}
        </span>
        <Button variant="primary" size="xs" icon={Rocket} onClick={() => onInstall(app)}>
          Install
        </Button>
      </div>
    </Card>
  );
});

function catalogAppToSeed(app: CatalogApp): DeploySeed {
  return {
    name: sanitizeName(app.id) || 'app',
    image: app.image,
    tag: app.tag || 'latest',
    engine: app.recommended_engine,
    ports: app.ports,
    volumes: app.volumes,
    env: app.env,
    description: app.tagline,
    notes: app.notes ?? null,
    compose_yaml: app.compose_yaml ?? null,
    web_port: app.web_port ?? null,
    skipInspect: true,
    repoForDocs: app.image.includes('.') ? undefined : app.image,
  };
}

function looksLikeUrlOrRegistry(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (!s) return false;
  return (
    s.startsWith('http://') ||
    s.startsWith('https://') ||
    s.startsWith('github.com/') ||
    s.startsWith('raw.githubusercontent.com/') ||
    s.startsWith('ghcr.io/') ||
    s.startsWith('lscr.io/') ||
    s.startsWith('quay.io/') ||
    s.startsWith('docker pull ') ||
    s.startsWith('podman pull ')
  );
}

function githubResultToSeed(res: GitHubResolveResult): DeploySeed {
  return {
    name: sanitizeName(res.name) || 'app',
    image: res.image,
    tag: res.tag || 'latest',
    ports: res.ports,
    volumes: res.volumes,
    env: res.env,
    restartPolicy: res.restart_policy || 'unless-stopped',
    description: res.description,
    notes: res.notes ?? null,
    compose_yaml: res.compose_yaml ?? null,
    web_port: res.web_port ?? null,
    readme: res.readme ?? null,
    sourceUrl: res.source_url ?? null,
    skipInspect: true,
  };
}

export function AppStorePage() {
  const navigate = useNavigate();

  const [tab, setTab] = useState<'hub' | 'templates'>('hub');
  const [queryInput, setQueryInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [category, setCategory] = useState('All');
  const [templateCategory, setTemplateCategory] = useState('All');
  const [templateQuery, setTemplateQuery] = useState('');
  const [officialOnly, setOfficialOnly] = useState(false);
  const [verifiedOnly, setVerifiedOnly] = useState(false);
  // Phones: category/official filters live behind a toggle so results start
  // near the top; on lg+ they are always visible (CSS below).
  const [filtersOpen, setFiltersOpen] = useState(false);
  const activeFilterCount =
    (category !== 'All' ? 1 : 0) + (officialOnly ? 1 : 0) + (verifiedOnly ? 1 : 0);
  const [page, setPage] = useState(1);

  const [catalogApps, setCatalogApps] = useState<CatalogApp[]>([]);
  const [results, setResults] = useState<HubSearchResult[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [deploySeed, setDeploySeed] = useState<DeploySeed | null>(null);
  const [deploySeedKey, setDeploySeedKey] = useState(0);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importUrl, setImportUrl] = useState('');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [inspectRepo, setInspectRepo] = useState<HubSearchResult | null>(null);
  const [repoDetail, setRepoDetail] = useState<HubRepoDetail | null>(null);
  const [repoLoading, setRepoLoading] = useState(false);
  const [repoError, setRepoError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const pageSize = 24;

  // Load curated templates once on mount
  useEffect(() => {
    let cancelled = false;
    api<{ apps: CatalogApp[] }>('/api/appstore/catalog')
      .then((res) => {
        if (!cancelled && Array.isArray(res.apps)) setCatalogApps(res.apps);
      })
      .catch(() => {
        /* templates are optional */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const fetchHub = useCallback(async (force = false) => {
    const params = new URLSearchParams();
    if (activeQuery.trim()) params.set('q', activeQuery.trim());
    params.set('page', String(page));
    params.set('size', String(pageSize));
    if (category !== 'All') params.set('category', category);
    if (officialOnly) params.set('official', 'true');
    if (verifiedOnly) params.set('verified', 'true');
    const cacheKey = params.toString();

    if (!force) {
      const hit = hubSearchClientCache.get(cacheKey);
      if (hit && Date.now() - hit.at < HUB_CLIENT_CACHE_TTL_MS) {
        setResults(hit.results);
        setTotal(hit.total);
        setError(null);
        setLoading(false);
        return;
      }
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);
    try {
      if (force) params.set('refresh', '1');
      const res = await api<{
        total?: number;
        page?: number;
        results: HubSearchResult[];
      }>(`/api/appstore/search?${params.toString()}`, { signal: controller.signal });
      if (controller.signal.aborted) return;

      const items = res.results ?? [];
      const count = res.total ?? items.length ?? 0;
      cacheSetBounded(hubSearchClientCache, cacheKey, { results: items, total: count, at: Date.now() });
      setResults(items);
      setTotal(count);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(getErrorMessage(err));
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [activeQuery, category, officialOnly, verifiedOnly, page]);

  useEffect(() => {
    void fetchHub();
    return () => {
      abortRef.current?.abort();
    };
  }, [fetchHub]);

  // Debounce live typing search
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (queryInput.trim() !== activeQuery) {
        setPage(1);
        setActiveQuery(queryInput.trim());
      }
    }, 320);
    return () => window.clearTimeout(timer);
  }, [queryInput, activeQuery]);

  // Matching curated templates when searching on Docker Hub (e.g. "immich", "minecraft", "nextcloud")
  const matchedTemplates = useMemo(() => {
    const q = activeQuery.trim().toLowerCase();
    if (!q || catalogApps.length === 0) return [];
    const tokens = q.split(/\s+/).filter(Boolean);
    return catalogApps
      .filter((app) => {
        const hay = `${app.id} ${app.name} ${app.image} ${app.tagline} ${(app.aliases ?? []).join(' ')}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      })
      .slice(0, 3);
  }, [activeQuery, catalogApps]);

  const templateCategories = useMemo(() => {
    const cats = new Set<string>(['All']);
    for (const a of catalogApps) if (a.category) cats.add(a.category);
    return Array.from(cats);
  }, [catalogApps]);

  const filteredTemplates = useMemo(() => {
    const q = templateQuery.trim().toLowerCase();
    return catalogApps.filter((a) => {
      if (templateCategory !== 'All' && a.category !== templateCategory) return false;
      if (!q) return true;
      const hay = `${a.id} ${a.name} ${a.tagline} ${a.image} ${a.category}`.toLowerCase();
      return hay.includes(q);
    });
  }, [catalogApps, templateCategory, templateQuery]);

  const openDetails = useCallback(async (item: HubSearchResult) => {
    setInspectRepo(item);
    setRepoError(null);
    const cached = hubRepoClientCache.get(item.name);
    if (cached && Date.now() - cached.at < HUB_CLIENT_CACHE_TTL_MS) {
      setRepoDetail(cached.detail);
      setRepoLoading(false);
      return;
    }
    setRepoDetail(null);
    setRepoLoading(true);
    try {
      const detail = await api<HubRepoDetail>(`/api/appstore/repo?repo=${encodeURIComponent(item.name)}`);
      cacheSetBounded(hubRepoClientCache, item.name, { detail, at: Date.now() });
      setRepoDetail(detail);
    } catch (err) {
      setRepoError(getErrorMessage(err));
    } finally {
      setRepoLoading(false);
    }
  }, []);

  const launchSeed = useCallback((seed: DeploySeed) => {
    setDeploySeedKey((k) => k + 1);
    setDeploySeed(seed);
  }, []);

  const openInstall = useCallback((item: HubSearchResult) => {
    const shortName = item.name.split('/').pop() ?? item.name;
    launchSeed({
      name: sanitizeName(shortName) || 'service',
      image: item.name,
      tag: 'latest',
      description: item.description,
      repoForDocs: item.name,
    });
  }, [launchSeed]);

  const openTemplateInstall = useCallback((app: CatalogApp) => {
    launchSeed(catalogAppToSeed(app));
  }, [launchSeed]);

  const openCustomImage = useCallback(() => {
    launchSeed({
      name: '',
      image: '',
      tag: 'latest',
      customImage: true,
    });
  }, [launchSeed]);

  const resolveAndOpenUrl = useCallback(async (raw: string) => {
    const target = raw.trim();
    if (!target) return;
    setImporting(true);
    setImportError(null);
    try {
      const res = await api<GitHubResolveResult>(
        `/api/appstore/github?url=${encodeURIComponent(target)}`,
      );
      setImportModalOpen(false);
      setImportUrl('');
      launchSeed(githubResultToSeed(res));
    } catch (err) {
      setImportError(getErrorMessage(err));
    } finally {
      setImporting(false);
    }
  }, [launchSeed]);

  const queryLooksLikeLink = useMemo(() => looksLikeUrlOrRegistry(queryInput), [queryInput]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="space-y-3 sm:space-y-5">
      <PageHeader
        title="Docker Hub"
        actions={
          <div className="no-scrollbar flex max-w-full items-center gap-2 overflow-x-auto pb-px max-sm:flex-nowrap [&>*]:shrink-0">
            <Button
              variant="secondary"
              size="sm"
              icon={Link2}
              onClick={() => {
                setImportError(null);
                setImportModalOpen(true);
              }}
            >
              <span className="sm:hidden">Import</span>
              <span className="max-sm:hidden">From GitHub / URL</span>
            </Button>
            <Button variant="secondary" size="sm" icon={Plus} onClick={openCustomImage} aria-label="Custom image">
              <span className="sm:hidden">Custom</span>
              <span className="max-sm:hidden">Custom image</span>
            </Button>
            {tab === 'hub' && (
              <IconButton
                tone="default"
                size="sm"
                label="Refresh Docker Hub results"
                icon={RefreshCw}
                loading={loading}
                onClick={() => void fetchHub(true)}
              />
            )}
          </div>
        }
      />

      <Tabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: 'hub', label: 'Docker Hub', icon: Box },
          { id: 'templates', label: 'Templates', icon: Layers, count: catalogApps.length || undefined },
        ]}
      />

      {tab === 'templates' ? (
        <div className="space-y-4">
          <Card className="space-y-3 p-4">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[#8c8c8c]" />
              <input
                type="text"
                value={templateQuery}
                onChange={(e) => setTemplateQuery(e.target.value)}
                placeholder="Filter curated templates"
                className="input pl-9 pr-8"
              />
              {templateQuery && (
                <button
                  type="button"
                  onClick={() => setTemplateQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-[#8c8c8c] hover:text-[#ffffff]"
                  aria-label="Clear filter"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </div>
            <div className="no-scrollbar flex flex-nowrap items-center gap-1.5 overflow-x-auto lg:flex-wrap">
              {templateCategories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setTemplateCategory(cat)}
                  className={classNames(
                    'shrink-0 border px-2.5 py-1 text-xs font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                    templateCategory === cat
                      ? 'border-white/[0.14] bg-[#1a1a1a] text-[#ffffff]'
                      : 'border-transparent bg-transparent text-[#8c8c8c] hover:bg-white/[0.04] hover:text-[#ffffff]',
                  )}
                >
                  {cat}
                </button>
              ))}
            </div>
          </Card>

          {filteredTemplates.length === 0 ? (
            <EmptyState
              icon={Layers}
              title="No matching templates"
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setTemplateQuery('');
                    setTemplateCategory('All');
                  }}
                >
                  Reset Filters
                </Button>
              }
            />
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {filteredTemplates.map((app) => (
                <TemplateCard key={app.id} app={app} onInstall={openTemplateInstall} />
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Search & Filters (sticky: search stays reachable while scrolling results) */}
          <Card className="sticky top-3 z-20 space-y-3 p-3 sm:p-4">
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[#8c8c8c]" />
                <input
                  type="text"
                  value={queryInput}
                  onChange={(e) => setQueryInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      if (looksLikeUrlOrRegistry(queryInput)) {
                        void resolveAndOpenUrl(queryInput);
                        return;
                      }
                      setPage(1);
                      setActiveQuery(queryInput.trim());
                    }
                  }}
                  placeholder="Search Docker Hub or paste a GitHub / GHCR / Compose URL"
                  className="input pl-9 pr-8"
                />
                {queryInput && (
                  <button
                    type="button"
                    onClick={() => {
                      setQueryInput('');
                      setActiveQuery('');
                      setPage(1);
                    }}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-[#8c8c8c] hover:text-[#ffffff]"
                    aria-label="Clear search"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setFiltersOpen((v) => !v)}
                  aria-expanded={filtersOpen}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 border border-white/[0.08] bg-[#0a0a0a] px-3 text-xs font-medium text-[#b3b3b3] transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-white/[0.05] hover:text-[#ffffff] md:hidden"
                >
                  <SlidersHorizontal className="size-4" />
                  Filters
                  {activeFilterCount > 0 && (
                    <span className="mono bg-white/[0.09] px-1.5 py-px text-[11px] leading-4 text-[#ffffff]">
                      {activeFilterCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOfficialOnly((v) => !v);
                    setPage(1);
                  }}
                  className={classNames(
                    'inline-flex h-8 items-center gap-1.5 border px-3 text-xs font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                    filtersOpen ? '' : 'max-md:hidden',
                    officialOnly
                      ? 'border-white/[0.18] bg-[#1a1a1a] text-[#93c5fd]'
                      : 'border-white/[0.08] bg-[#0a0a0a] text-[#b3b3b3] hover:bg-white/[0.05] hover:text-[#ffffff]',
                  )}
                >
                  <ShieldCheck className="size-4" />
                  Official
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setVerifiedOnly((v) => !v);
                    setPage(1);
                  }}
                  className={classNames(
                    'inline-flex h-8 items-center gap-1.5 border px-3 text-xs font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                    filtersOpen ? '' : 'max-md:hidden',
                    verifiedOnly
                      ? 'border-white/[0.18] bg-[#1a1a1a] text-[#93c5fd]'
                      : 'border-white/[0.08] bg-[#0a0a0a] text-[#b3b3b3] hover:bg-white/[0.05] hover:text-[#ffffff]',
                  )}
                >
                  <BadgeCheck className="size-4" />
                  Verified
                </button>
              </div>
            </div>

            {/* Categories: one swipeable row on phones instead of 3 wrapped rows */}
            <div
              className={classNames(
                'no-scrollbar items-center gap-1.5 overflow-x-auto max-md:flex-nowrap md:flex md:flex-wrap',
                filtersOpen ? 'flex' : 'hidden',
              )}
            >
              {HUB_CATEGORIES.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => {
                    setCategory(cat.id);
                    setPage(1);
                  }}
                  className={classNames(
                    'shrink-0 border px-2.5 py-1 text-xs font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                    category === cat.id
                      ? 'border-white/[0.14] bg-[#1a1a1a] text-[#ffffff]'
                      : 'border-transparent bg-transparent text-[#8c8c8c] hover:bg-white/[0.04] hover:text-[#ffffff]',
                  )}
                >
                  {cat.label}
                </button>
              ))}
            </div>
          </Card>

          {queryLooksLikeLink && (
            <div className="flex flex-wrap items-center justify-between gap-2 border border-[#2563eb]/40 bg-[#2563eb]/[0.08] px-3.5 py-2.5 text-xs">
              <div className="min-w-0 flex-1">
                <span className="text-[#d4d4d4]">Detected link: </span>
                <span className="font-mono text-[#93c5fd]">{queryInput.trim()}</span>
                {importError && <p className="mt-1 text-[#f59ea0]">{importError}</p>}
              </div>
              <Button
                variant="primary"
                size="xs"
                icon={Link2}
                loading={importing}
                onClick={() => void resolveAndOpenUrl(queryInput)}
              >
                Import &amp; configure
              </Button>
            </div>
          )}

          {error && (
            <Notice tone="rose">
              Could not reach Docker Hub: {error}
            </Notice>
          )}

          {/* Pinned matching verified templates when searching Docker Hub */}
          {matchedTemplates.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-[#b3b3b3]">
                <span>Verified templates matching "{activeQuery}"</span>
                <button
                  type="button"
                  onClick={() => setTab('templates')}
                  className="text-xs text-[#60a5fa] hover:underline"
                >
                  All templates
                </button>
              </div>
              <div className="no-scrollbar -mx-3 flex snap-x snap-mandatory gap-3 overflow-x-auto px-3 pb-1 sm:mx-0 sm:grid sm:snap-none sm:overflow-visible sm:px-0 sm:pb-0 lg:grid-cols-3">
                {matchedTemplates.map((app) => (
                  <div key={app.id} className="w-[82%] shrink-0 snap-start sm:w-auto">
                    <TemplateCard app={app} onInstall={openTemplateInstall} />
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Results meta bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#b3b3b3]">
            <span>
              {loading
                ? 'Searching Docker Hub…'
                : activeQuery
                  ? `${total.toLocaleString()} results for "${activeQuery}"`
                  : `${total.toLocaleString()} Linux images on Docker Hub`}
            </span>
            {total > pageSize && (
              <div className="flex items-center gap-1.5">
                <Button
                  variant="secondary"
                  size="xs"
                  icon={ChevronLeft}
                  disabled={page <= 1 || loading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Prev
                </Button>
                <span className="mono px-2 text-[11px] text-[#b3b3b3]">
                  Page {page} / {Math.min(totalPages, 100)}
                </span>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={page >= Math.min(totalPages, 100) || loading}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                  <ChevronRight className="size-3.5" />
                </Button>
              </div>
            )}
          </div>

          {/* Results Grid */}
          {loading && results.length === 0 ? (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {Array.from({ length: 9 }).map((_, idx) => (
                <Card key={idx} className="space-y-3 p-4">
                  <div className="flex items-center gap-3">
                    <Skeleton className="size-10" />
                    <div className="flex-1 space-y-1.5">
                      <Skeleton className="h-4 w-32" />
                      <Skeleton className="h-3 w-20" />
                    </div>
                  </div>
                  <Skeleton className="h-8 w-full" />
                  <div className="flex justify-between pt-1">
                    <Skeleton className="h-4 w-24" />
                    <Skeleton className="h-7 w-20" />
                  </div>
                </Card>
              ))}
            </div>
          ) : results.length === 0 ? (
            <EmptyState
              icon={Box}
              title="No images found on Docker Hub"
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setQueryInput('');
                    setActiveQuery('');
                    setCategory('All');
                    setOfficialOnly(false);
                    setVerifiedOnly(false);
                    setPage(1);
                  }}
                >
                  Reset Filters
                </Button>
              }
            />
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {results.map((item) => (
                <RepoCard
                  key={item.name}
                  item={item}
                  onDetails={openDetails}
                  onInstall={openInstall}
                />
              ))}
            </div>
          )}

          {total > pageSize && (
            <div className="flex items-center justify-center gap-1.5 lg:hidden">
              <Button
                variant="secondary"
                size="xs"
                icon={ChevronLeft}
                disabled={page <= 1 || loading}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Prev
              </Button>
              <span className="mono px-2 text-[11px] text-[#b3b3b3]">
                Page {page} / {Math.min(totalPages, 100)}
              </span>
              <Button
                variant="secondary"
                size="xs"
                disabled={page >= Math.min(totalPages, 100) || loading}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          )}
        </>
      )}

      {/* Repository Details Drawer */}
      <Drawer
        open={Boolean(inspectRepo)}
        onClose={() => setInspectRepo(null)}
        title={inspectRepo?.name ?? 'Repository'}
        subtitle={inspectRepo?.publisher ? `Published by ${inspectRepo.publisher}` : 'Docker Hub repository'}
        icon={BookOpen}
        headerExtra={
          inspectRepo && (
            <Button
              variant="primary"
              size="xs"
              icon={Rocket}
              onClick={() => {
                const target = inspectRepo;
                setInspectRepo(null);
                openInstall(target);
              }}
            >
              Install
            </Button>
          )
        }
      >
        {inspectRepo && (
          <div className="space-y-4 p-5">
            <div className="flex items-start gap-3">
              <RepoLogo logoUrl={inspectRepo.logo_url} name={inspectRepo.name} />
              <div className="min-w-0 flex-1">
                <p className="text-xs leading-relaxed text-[#d4d4d4]">
                  {repoDetail?.description || inspectRepo.description || 'No summary available'}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-3 font-mono text-[11px] text-[#b3b3b3]">
                  <span>Pulls: {inspectRepo.pull_count_label || formatCompact(repoDetail?.pull_count ?? inspectRepo.pull_count)}</span>
                  <span>Stars: {formatCompact(repoDetail?.star_count ?? inspectRepo.star_count)}</span>
                  {repoDetail?.last_updated && <span>Updated {formatRelative(repoDetail.last_updated)}</span>}
                </div>
              </div>
            </div>

            {repoDetail?.hub_url && (
              <a
                href={repoDetail.hub_url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-xs text-[#60a5fa] hover:underline"
              >
                Open on Docker Hub
                <ExternalLink className="size-3" />
              </a>
            )}

            <div className="divider" />

            <div>
              <h3 className="mb-2 text-xs font-medium text-[#b3b3b3]">
                Docker Hub README
              </h3>
              {repoLoading ? (
                <div className="space-y-2">
                  <Skeleton className="h-4 w-3/4" />
                  <Skeleton className="h-4 w-full" />
                  <Skeleton className="h-4 w-5/6" />
                </div>
              ) : repoError ? (
                <Notice tone="amber">{repoError}</Notice>
              ) : repoDetail?.full_description ? (
                <div className="max-h-[62vh] overflow-auto border border-white/[0.08] bg-[#0a0a0a] p-3.5">
                  <MarkdownView content={repoDetail.full_description} />
                </div>
              ) : (
                <p className="text-xs text-[#8c8c8c]">No README available</p>
              )}
            </div>
          </div>
        )}
      </Drawer>

      {/* Import from GitHub / URL Modal */}
      <Modal
        open={importModalOpen}
        onClose={() => {
          if (!importing) setImportModalOpen(false);
        }}
        title="Import from GitHub or URL"
        icon={Link2}
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setImportModalOpen(false)} disabled={importing}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={Rocket}
              loading={importing}
              disabled={!importUrl.trim()}
              onClick={() => void resolveAndOpenUrl(importUrl)}
            >
              {importing ? 'Resolving…' : 'Import & configure'}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Field
            label="GitHub repo, GHCR package, Compose YAML, or project URL"
            htmlFor="github-import-url"
            hint="Examples: github.com/owner/repo · ghcr.io/owner/app · docker-compose.yml link · project site"
          >
            <input
              id="github-import-url"
              className="input mono"
              value={importUrl}
              onChange={(e) => {
                setImportUrl(e.target.value);
                setImportError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && importUrl.trim() && !importing) {
                  void resolveAndOpenUrl(importUrl);
                }
              }}
              placeholder="https://github.com/owner/repo or https://opensync.pskv.cc/"
              autoFocus
              disabled={importing}
            />
          </Field>
          {importError && <Notice tone="rose">{importError}</Notice>}
        </div>
      </Modal>

      {/* Guided Docker / Podman Deploy Wizard */}
      {deploySeed && (
        <DeployWizard
          key={deploySeedKey}
          seed={deploySeed}
          catalogApps={catalogApps}
          onSwitchTemplate={openTemplateInstall}
          onClose={() => setDeploySeed(null)}
          onDeployed={() => {
            setDeploySeed(null);
            navigate('/containers');
          }}
        />
      )}
    </div>
  );
}
