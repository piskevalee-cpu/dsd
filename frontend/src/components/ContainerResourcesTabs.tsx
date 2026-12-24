import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Download,
  HardDrive,
  Image as ImageIcon,
  Network,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { api, getErrorMessage } from '../lib/api';
import { formatBytes, formatRelative, shortId } from '../lib/format';
import type { ContainerNetworkInfo, ImageInfo, RuntimeDf, RuntimeInfo, VolumeInfo } from '../types';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  EngineBadge,
  Field,
  IconButton,
  Modal,
  Notice,
  Skeleton,
} from './ui';
import { useConfirm } from './Confirm';
import { useToast } from './Toast';

/* ================================================================== */
/* Runtime Storage / DF Summary Bar                                    */
/* ================================================================== */

export function StorageDfBar({
  df,
  onPrune,
}: {
  df: RuntimeDf[] | null;
  onPrune: (runtimeId: string, target: 'containers' | 'images' | 'volumes' | 'networks' | 'build', all?: boolean) => void;
}) {
  if (!df || df.length === 0) return null;
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {df.map((rt) => {
        const total = Math.max(1, rt.images_size_bytes + rt.containers_size_bytes + rt.volumes_size_bytes + rt.build_cache_bytes);
        const pct = (n: number) => `${Math.max(n > 0 ? 1.5 : 0, (n / total) * 100).toFixed(1)}%`;
        return (
          <Card key={rt.runtime_id} className="min-w-0 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <EngineBadge engine={rt.engine} />
                <span className="truncate font-mono text-xs text-white">{rt.runtime_id}</span>
              </div>
              <Badge tone={rt.total_reclaimable_bytes > 0 ? 'amber' : 'zinc'}>
                {formatBytes(rt.total_reclaimable_bytes)} reclaimable
              </Badge>
            </div>

            {/* Proportional stacked disk usage bar */}
            <div className="mt-3 flex h-1.5 w-full overflow-hidden bg-white/[0.06]" aria-hidden="true">
              <div className="h-full bg-[#ffffff]/80" style={{ width: pct(rt.images_size_bytes) }} title={`Images: ${formatBytes(rt.images_size_bytes)}`} />
              <div className="h-full bg-[#60a5fa]/80" style={{ width: pct(rt.containers_size_bytes) }} title={`Containers: ${formatBytes(rt.containers_size_bytes)}`} />
              <div className="h-full bg-[#4cc38a]/80" style={{ width: pct(rt.volumes_size_bytes) }} title={`Volumes: ${formatBytes(rt.volumes_size_bytes)}`} />
              <div className="h-full bg-[#e0a542]/80" style={{ width: pct(rt.build_cache_bytes) }} title={`Build cache: ${formatBytes(rt.build_cache_bytes)}`} />
            </div>

            <div className="mt-3 grid grid-cols-2 gap-3 text-[11px] sm:grid-cols-4">
              <div>
                <p className="flex items-center gap-1.5 text-[#8c8c8c]">
                  <span className="inline-block size-1.5 bg-[#ffffff]/80" /> Images
                </p>
                <p className="mt-0.5 font-mono text-white tnum">{formatBytes(rt.images_size_bytes)}</p>
                <p className="font-mono text-[11px] text-[#8c8c8c]">{rt.images_count} total</p>
              </div>
              <div>
                <p className="flex items-center gap-1.5 text-[#8c8c8c]">
                  <span className="inline-block size-1.5 bg-[#60a5fa]/80" /> Containers
                </p>
                <p className="mt-0.5 font-mono text-white tnum">{formatBytes(rt.containers_size_bytes)}</p>
                <p className="font-mono text-[11px] text-[#8c8c8c]">{rt.containers_count} total</p>
              </div>
              <div>
                <p className="flex items-center gap-1.5 text-[#8c8c8c]">
                  <span className="inline-block size-1.5 bg-[#4cc38a]/80" /> Volumes
                </p>
                <p className="mt-0.5 font-mono text-white tnum">{formatBytes(rt.volumes_size_bytes)}</p>
                <p className="font-mono text-[11px] text-[#8c8c8c]">{rt.volumes_count} total</p>
              </div>
              <div>
                <p className="flex items-center gap-1.5 text-[#8c8c8c]">
                  <span className="inline-block size-1.5 bg-[#e0a542]/80" /> Build cache
                </p>
                <p className="mt-0.5 font-mono text-white tnum">{formatBytes(rt.build_cache_bytes)}</p>
              </div>
            </div>
            {rt.total_reclaimable_bytes > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-white/[0.07] pt-2.5">
                <span className="mr-0.5 text-[11px] text-[#8c8c8c]">Prune:</span>
                {rt.images_reclaimable_bytes > 0 && (
                  <Button size="xs" variant="secondary" onClick={() => onPrune(rt.runtime_id, 'images', false)}>
                    Images ({formatBytes(rt.images_reclaimable_bytes)})
                  </Button>
                )}
                {rt.containers_reclaimable_bytes > 0 && (
                  <Button size="xs" variant="secondary" onClick={() => onPrune(rt.runtime_id, 'containers')}>
                    Stopped
                  </Button>
                )}
                {rt.build_cache_bytes > 0 && (
                  <Button size="xs" variant="secondary" onClick={() => onPrune(rt.runtime_id, 'build')}>
                    Build cache
                  </Button>
                )}
                {rt.volumes_reclaimable_bytes > 0 && (
                  <Button size="xs" variant="danger" onClick={() => onPrune(rt.runtime_id, 'volumes')}>
                    Volumes
                  </Button>
                )}
              </div>
            )}
          </Card>
        );
      })}
    </div>
  );
}

/* ================================================================== */
/* Images Tab                                                          */
/* ================================================================== */

export function ImagesTab({ runtimes }: { runtimes: RuntimeInfo[] | null }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [images, setImages] = useState<ImageInfo[] | null>(null);
  const [df, setDf] = useState<RuntimeDf[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [pullOpen, setPullOpen] = useState(false);
  const [pullImage, setPullImage] = useState('');
  const [pullRuntime, setPullRuntime] = useState('');
  const [pulling, setPulling] = useState(false);

  const availableRuntimes = useMemo(() => (runtimes ?? []).filter((r) => r.available), [runtimes]);

  useEffect(() => {
    if (!pullRuntime && availableRuntimes.length > 0) setPullRuntime(availableRuntimes[0].id);
  }, [availableRuntimes, pullRuntime]);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [imRes, dfRes] = await Promise.all([
        api<{ images: ImageInfo[] }>('/api/images'),
        api<{ runtimes: RuntimeDf[] }>('/api/system/df').catch(() => ({ runtimes: [] })),
      ]);
      setImages(imRes.images ?? []);
      setDf(dfRes.runtimes ?? []);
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

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (images ?? []).filter((im) => {
      if (!q) return true;
      return [im.id, im.runtime_id, ...im.repo_tags, ...im.used_by].join(' ').toLowerCase().includes(q);
    });
  }, [images, query]);

  const handlePull = async () => {
    if (!pullImage.trim() || !pullRuntime) return;
    setPulling(true);
    try {
      await api('/api/images/pull', { method: 'POST', body: { runtime_id: pullRuntime, image: pullImage.trim() } });
      toast.success(`Pulled ${pullImage.trim()}`);
      setPullOpen(false);
      setPullImage('');
      await load(true);
    } catch (err) {
      toast.error('Pull failed', getErrorMessage(err));
    } finally {
      setPulling(false);
    }
  };

  const handleDelete = async (im: ImageInfo) => {
    const label = im.repo_tags[0] || shortId(im.id, 12);
    const ok = await confirm({
      title: `Remove image "${label}"?`,
      description: `Deletes this image from ${im.runtime_id}. Containers currently using it must be stopped/removed first.`,
      confirmLabel: 'Remove Image',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/images/${encodeURIComponent(im.runtime_id)}/${encodeURIComponent(im.id)}`, { method: 'DELETE' });
      toast.success(`Removed ${label}`);
      await load(true);
    } catch (err) {
      toast.error('Could not remove image', getErrorMessage(err));
    }
  };

  const handlePrune = async (runtimeId: string, target: 'containers' | 'images' | 'volumes' | 'networks' | 'build', all = false) => {
    const ok = await confirm({
      title: `Prune unused ${target} on ${runtimeId}?`,
      description: target === 'volumes'
        ? 'Removes all anonymous/unused volumes not referenced by any container. Data in unused volumes will be permanently lost.'
        : `Removes unused ${target} to reclaim disk space on ${runtimeId}.`,
      confirmLabel: `Prune ${target}`,
      danger: true,
    });
    if (!ok) return;
    try {
      await api('/api/system/prune', { method: 'POST', body: { runtime_id: runtimeId, target, all } });
      toast.success(`Pruned ${target} on ${runtimeId}`);
      await load(true);
    } catch (err) {
      toast.error(`Prune ${target} failed`, getErrorMessage(err));
    }
  };

  return (
    <div className="space-y-4">
      <StorageDfBar df={df} onPrune={(rid, t, a) => void handlePrune(rid, t, a)} />

      <Card className="p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#8c8c8c]" />
            <input
              className="input h-8 pl-8 text-xs"
              placeholder="Search images by tag, ID, or container"
              aria-label="Search images"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <Button size="sm" variant="primary" icon={Download} onClick={() => setPullOpen(true)} disabled={availableRuntimes.length === 0}>
            Pull image
          </Button>
          <IconButton label="Reload images" icon={RefreshCw} loading={loading} onClick={() => void load(true)} />
        </div>
      </Card>

      {error && <Notice tone="rose">{error}</Notice>}

      {loading && !images ? (
        <Card className="space-y-2 p-4">
          {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-11 w-full" />)}
        </Card>
      ) : filtered.length === 0 ? (
        <EmptyState icon={ImageIcon} title="No images found" />
      ) : (
        <>
          <Card className="hidden overflow-hidden md:block">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-white/[0.07] bg-white/[0.02] text-[#8c8c8c]">
                    <th className="px-4 py-2.5 font-semibold">Tag / ID</th>
                    <th className="px-3 py-2.5 font-semibold">Engine</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Size</th>
                    <th className="px-3 py-2.5 font-semibold">Used by</th>
                    <th className="px-3 py-2.5 font-semibold">Created</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {filtered.map((im) => (
                    <tr key={`${im.runtime_id}:${im.id}`} className="hover:bg-white/[0.025]">
                      <td className="max-w-[340px] px-4 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-mono text-white" title={im.repo_tags.join(', ') || im.id}>
                            {im.dangling ? '<none>:<none>' : im.repo_tags[0]}
                          </span>
                          {im.dangling && <Badge tone="amber">dangling</Badge>}
                          {im.repo_tags.length > 1 && <Badge tone="zinc">+{im.repo_tags.length - 1}</Badge>}
                        </div>
                        <p className="mt-0.5 font-mono text-[11px] text-[#8c8c8c]">{shortId(im.id.replace(/^sha256:/, ''), 12)}</p>
                      </td>
                      <td className="px-3 py-2.5"><EngineBadge engine={im.engine} /></td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[#d4d4d4] tnum">{formatBytes(im.size_bytes)}</td>
                      <td className="px-3 py-2.5">
                        {im.used_by.length > 0 ? (
                          <span className="font-mono text-[#b3b3b3]" title={im.used_by.join(', ')}>
                            {im.used_by.slice(0, 2).join(', ')}{im.used_by.length > 2 ? ` +${im.used_by.length - 2}` : ''}
                          </span>
                        ) : im.containers_count > 0 ? (
                          <span className="text-[#b3b3b3]">{im.containers_count} container{im.containers_count === 1 ? '' : 's'}</span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-[#8c8c8c]">
                            <span aria-hidden="true" className="inline-block size-1.5 bg-[#e0a542]" />
                            unused
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-[#8c8c8c]">{im.created > 0 ? formatRelative(im.created) : '—'}</td>
                      <td className="px-3 py-2.5 text-right">
                        <IconButton label="Remove image" icon={Trash2} tone="danger" className="text-[#e57376]/75" onClick={() => void handleDelete(im)} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          <div className="space-y-2.5 md:hidden">
            {filtered.map((im) => (
              <Card key={`${im.runtime_id}:${im.id}`} className="min-w-0 p-3.5 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-mono text-white">{im.dangling ? '<none>:<none>' : im.repo_tags[0]}</p>
                    <p className="mt-0.5 font-mono text-[11px] text-[#8c8c8c]">{shortId(im.id.replace(/^sha256:/, ''), 12)}</p>
                  </div>
                  <IconButton label="Remove image" icon={Trash2} tone="danger" className="text-[#e57376]/75" onClick={() => void handleDelete(im)} />
                </div>
                <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px] text-[#b3b3b3]">
                  <EngineBadge engine={im.engine} />
                  {im.dangling && <Badge tone="amber">dangling</Badge>}
                  <span className="font-mono tnum">{formatBytes(im.size_bytes)}</span>
                  <span className="text-[#8c8c8c]">·</span>
                  <span className="text-[#8c8c8c]">{im.containers_count > 0 ? `${im.containers_count} used` : 'unused'}</span>
                </div>
              </Card>
            ))}
          </div>
        </>
      )}

      {pullOpen && (
        <Modal
          open
          onClose={() => setPullOpen(false)}
          title="Pull Image"
          icon={Download}
          footer={
            <>
              <Button variant="ghost" onClick={() => setPullOpen(false)}>Cancel</Button>
              <Button variant="primary" icon={Download} loading={pulling} onClick={() => void handlePull()} disabled={!pullImage.trim()}>
                Pull
              </Button>
            </>
          }
        >
          <div className="space-y-4">
            <Field label="Runtime">
              <select className="input h-9 text-xs" value={pullRuntime} onChange={(e) => setPullRuntime(e.target.value)}>
                {availableRuntimes.map((r) => (
                  <option key={r.id} value={r.id}>{r.id} ({r.engine} · {r.owner})</option>
                ))}
              </select>
            </Field>
            <Field label="Image reference" hint="e.g. nginx:alpine or ghcr.io/org/app:latest">
              <input
                className="input mono h-9 text-xs"
                value={pullImage}
                onChange={(e) => setPullImage(e.target.value)}
                placeholder="docker.io/library/alpine:latest"
                autoFocus
                onKeyDown={(e) => { if (e.key === 'Enter') void handlePull(); }}
              />
            </Field>
          </div>
        </Modal>
      )}
    </div>
  );
}

/* ================================================================== */
/* Volumes Tab                                                         */
/* ================================================================== */

export function VolumesTab({ runtimes }: { runtimes: RuntimeInfo[] | null }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [volumes, setVolumes] = useState<VolumeInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDriver, setNewDriver] = useState('local');
  const [newRuntime, setNewRuntime] = useState('');
  const [creating, setCreating] = useState(false);

  const availableRuntimes = useMemo(() => (runtimes ?? []).filter((r) => r.available), [runtimes]);

  useEffect(() => {
    if (!newRuntime && availableRuntimes.length > 0) setNewRuntime(availableRuntimes[0].id);
  }, [availableRuntimes, newRuntime]);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api<{ volumes: VolumeInfo[] }>('/api/volumes');
      setVolumes(res.volumes ?? []);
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

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (volumes ?? []).filter((v) => !q || `${v.name} ${v.driver} ${v.mountpoint} ${v.runtime_id}`.toLowerCase().includes(q));
  }, [volumes, query]);

  const handleCreate = async () => {
    if (!newName.trim() || !newRuntime) return;
    setCreating(true);
    try {
      await api('/api/volumes', { method: 'POST', body: { runtime_id: newRuntime, name: newName.trim(), driver: newDriver.trim() || 'local' } });
      toast.success(`Created volume ${newName.trim()}`);
      setCreateOpen(false);
      setNewName('');
      await load(true);
    } catch (err) {
      toast.error('Create volume failed', getErrorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (v: VolumeInfo) => {
    const ok = await confirm({
      title: `Delete volume "${v.name}"?`,
      description: 'All data stored inside this volume will be permanently deleted.',
      confirmLabel: 'Delete Volume',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/volumes/${encodeURIComponent(v.runtime_id)}/${encodeURIComponent(v.name)}`, { method: 'DELETE' });
      toast.success(`Deleted volume ${v.name}`);
      await load(true);
    } catch (err) {
      toast.error('Could not delete volume', getErrorMessage(err));
    }
  };

  return (
    <div className="space-y-4">
      <Card className="p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#8c8c8c]" />
            <input className="input h-8 pl-8 text-xs" placeholder="Search volumes" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <Button size="sm" variant="primary" icon={Plus} onClick={() => setCreateOpen(true)} disabled={availableRuntimes.length === 0}>
            New volume
          </Button>
          <IconButton label="Reload volumes" icon={RefreshCw} loading={loading} onClick={() => void load(true)} />
        </div>
      </Card>

      {error && <Notice tone="rose">{error}</Notice>}

      {loading && !volumes ? (
        <Card className="space-y-2 p-4">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-11 w-full" />)}</Card>
      ) : filtered.length === 0 ? (
        <EmptyState icon={HardDrive} title="No volumes found" />
      ) : (
        <>
          <Card className="hidden overflow-hidden md:block">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-white/[0.07] bg-white/[0.02] text-[#8c8c8c]">
                    <th className="px-4 py-2.5 font-semibold">Name</th>
                    <th className="px-3 py-2.5 font-semibold">Engine</th>
                    <th className="px-3 py-2.5 font-semibold">Driver</th>
                    <th className="px-3 py-2.5 font-semibold">Mountpoint</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {filtered.map((v) => (
                    <tr key={`${v.runtime_id}:${v.name}`} className="hover:bg-white/[0.025]">
                      <td className="px-4 py-2.5 font-mono text-white">{v.name}</td>
                      <td className="px-3 py-2.5"><EngineBadge engine={v.engine} /></td>
                      <td className="px-3 py-2.5"><Badge tone="zinc">{v.driver}</Badge></td>
                      <td className="max-w-[340px] truncate px-3 py-2.5 font-mono text-[11px] text-[#8c8c8c]" title={v.mountpoint}>{v.mountpoint || '—'}</td>
                      <td className="px-3 py-2.5 text-right">
                        <IconButton label="Delete volume" icon={Trash2} tone="danger" className="text-[#e57376]/75" onClick={() => void handleDelete(v)} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          <div className="space-y-2.5 md:hidden">
            {filtered.map((v) => (
              <Card key={`${v.runtime_id}:${v.name}`} className="min-w-0 p-3.5 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-mono text-white">{v.name}</p>
                    <p className="mt-0.5 truncate font-mono text-[11px] text-[#8c8c8c]" title={v.mountpoint}>{v.mountpoint || '—'}</p>
                  </div>
                  <IconButton label="Delete volume" icon={Trash2} tone="danger" className="text-[#e57376]/75" onClick={() => void handleDelete(v)} />
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <EngineBadge engine={v.engine} />
                  <Badge tone="zinc">{v.driver}</Badge>
                </div>
              </Card>
            ))}
          </div>
        </>
      )}

      {createOpen && (
        <Modal
          open
          onClose={() => setCreateOpen(false)}
          title="Create Volume"
          icon={HardDrive}
          footer={
            <>
              <Button variant="ghost" onClick={() => setCreateOpen(false)}>Cancel</Button>
              <Button variant="primary" icon={Plus} loading={creating} onClick={() => void handleCreate()} disabled={!newName.trim()}>Create</Button>
            </>
          }
        >
          <div className="space-y-4">
            <Field label="Runtime">
              <select className="input h-9 text-xs" value={newRuntime} onChange={(e) => setNewRuntime(e.target.value)}>
                {availableRuntimes.map((r) => <option key={r.id} value={r.id}>{r.id} ({r.engine})</option>)}
              </select>
            </Field>
            <Field label="Volume name">
              <input className="input mono h-9 text-xs" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="app-data" autoFocus />
            </Field>
            <Field label="Driver">
              <input className="input mono h-9 text-xs" value={newDriver} onChange={(e) => setNewDriver(e.target.value)} placeholder="local" />
            </Field>
          </div>
        </Modal>
      )}
    </div>
  );
}

/* ================================================================== */
/* Networks Tab                                                        */
/* ================================================================== */

export function NetworksTab({ runtimes }: { runtimes: RuntimeInfo[] | null }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [networks, setNetworks] = useState<ContainerNetworkInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDriver, setNewDriver] = useState('bridge');
  const [newInternal, setNewInternal] = useState(false);
  const [newRuntime, setNewRuntime] = useState('');
  const [creating, setCreating] = useState(false);

  const availableRuntimes = useMemo(() => (runtimes ?? []).filter((r) => r.available), [runtimes]);

  useEffect(() => {
    if (!newRuntime && availableRuntimes.length > 0) setNewRuntime(availableRuntimes[0].id);
  }, [availableRuntimes, newRuntime]);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api<{ networks: ContainerNetworkInfo[] }>('/api/networks');
      setNetworks(res.networks ?? []);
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

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (networks ?? []).filter((n) => !q || `${n.name} ${n.driver} ${n.subnets.join(' ')} ${n.runtime_id}`.toLowerCase().includes(q));
  }, [networks, query]);

  const handleCreate = async () => {
    if (!newName.trim() || !newRuntime) return;
    setCreating(true);
    try {
      await api('/api/networks', {
        method: 'POST',
        body: { runtime_id: newRuntime, name: newName.trim(), driver: newDriver.trim() || 'bridge', internal: newInternal },
      });
      toast.success(`Created network ${newName.trim()}`);
      setCreateOpen(false);
      setNewName('');
      await load(true);
    } catch (err) {
      toast.error('Create network failed', getErrorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (n: ContainerNetworkInfo) => {
    const ok = await confirm({
      title: `Delete network "${n.name}"?`,
      description: 'Removes this network from the container runtime. Connected containers must be detached first.',
      confirmLabel: 'Delete Network',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/networks/${encodeURIComponent(n.runtime_id)}/${encodeURIComponent(n.id)}`, { method: 'DELETE' });
      toast.success(`Deleted network ${n.name}`);
      await load(true);
    } catch (err) {
      toast.error('Could not delete network', getErrorMessage(err));
    }
  };

  return (
    <div className="space-y-4">
      <Card className="p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#8c8c8c]" />
            <input className="input h-8 pl-8 text-xs" placeholder="Search networks" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <Button size="sm" variant="primary" icon={Plus} onClick={() => setCreateOpen(true)} disabled={availableRuntimes.length === 0}>
            New network
          </Button>
          <IconButton label="Reload networks" icon={RefreshCw} loading={loading} onClick={() => void load(true)} />
        </div>
      </Card>

      {error && <Notice tone="rose">{error}</Notice>}

      {loading && !networks ? (
        <Card className="space-y-2 p-4">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-11 w-full" />)}</Card>
      ) : filtered.length === 0 ? (
        <EmptyState icon={Network} title="No networks found" />
      ) : (
        <>
          <Card className="hidden overflow-hidden md:block">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-white/[0.07] bg-white/[0.02] text-[#8c8c8c]">
                    <th className="px-4 py-2.5 font-semibold">Name</th>
                    <th className="px-3 py-2.5 font-semibold">Engine</th>
                    <th className="px-3 py-2.5 font-semibold">Driver</th>
                    <th className="px-3 py-2.5 font-semibold">Subnet / Gateway</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Containers</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {filtered.map((n) => (
                    <tr key={`${n.runtime_id}:${n.id}`} className="hover:bg-white/[0.025]">
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-white">{n.name}</span>
                          {n.internal && <Badge tone="amber">internal</Badge>}
                          {n.is_default && <Badge tone="zinc">default</Badge>}
                        </div>
                      </td>
                      <td className="px-3 py-2.5"><EngineBadge engine={n.engine} /></td>
                      <td className="px-3 py-2.5 font-mono text-[#b3b3b3]">{n.driver || '—'}</td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-[#8c8c8c]">
                        {n.subnets.length > 0 ? n.subnets.join(', ') : '—'}
                        {n.gateways.length > 0 ? ` · gw ${n.gateways[0]}` : ''}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-[#b3b3b3] tnum">{n.containers_count}</td>
                      <td className="px-3 py-2.5 text-right">
                        {!n.is_default && (
                          <IconButton label="Delete network" icon={Trash2} tone="danger" className="text-[#e57376]/75" onClick={() => void handleDelete(n)} />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          <div className="space-y-2.5 md:hidden">
            {filtered.map((n) => (
              <Card key={`${n.runtime_id}:${n.id}`} className="min-w-0 p-3.5 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-mono text-white">{n.name}</span>
                      {n.internal && <Badge tone="amber">internal</Badge>}
                      {n.is_default && <Badge tone="zinc">default</Badge>}
                    </div>
                    <p className="mt-0.5 font-mono text-[11px] text-[#8c8c8c]">
                      {n.subnets.length > 0 ? n.subnets.join(', ') : '—'}
                    </p>
                  </div>
                  {!n.is_default && (
                    <IconButton label="Delete network" icon={Trash2} tone="danger" className="text-[#e57376]/75" onClick={() => void handleDelete(n)} />
                  )}
                </div>
                <div className="mt-2 flex items-center gap-2 text-[11px] text-[#b3b3b3]">
                  <EngineBadge engine={n.engine} />
                  <span className="font-mono">{n.driver || '—'}</span>
                  <span className="text-[#8c8c8c]">·</span>
                  <span className="font-mono tnum">{n.containers_count} container{n.containers_count === 1 ? '' : 's'}</span>
                </div>
              </Card>
            ))}
          </div>
        </>
      )}

      {createOpen && (
        <Modal
          open
          onClose={() => setCreateOpen(false)}
          title="Create Network"
          icon={Network}
          footer={
            <>
              <Button variant="ghost" onClick={() => setCreateOpen(false)}>Cancel</Button>
              <Button variant="primary" icon={Plus} loading={creating} onClick={() => void handleCreate()} disabled={!newName.trim()}>Create</Button>
            </>
          }
        >
          <div className="space-y-4">
            <Field label="Runtime">
              <select className="input h-9 text-xs" value={newRuntime} onChange={(e) => setNewRuntime(e.target.value)}>
                {availableRuntimes.map((r) => <option key={r.id} value={r.id}>{r.id} ({r.engine})</option>)}
              </select>
            </Field>
            <Field label="Network name">
              <input className="input mono h-9 text-xs" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="proxy-net" autoFocus />
            </Field>
            <Field label="Driver">
              <select className="input h-9 text-xs" value={newDriver} onChange={(e) => setNewDriver(e.target.value)}>
                <option value="bridge">bridge</option>
                <option value="overlay">overlay</option>
                <option value="macvlan">macvlan</option>
              </select>
            </Field>
            <label className="flex items-center gap-2 text-xs text-[#d4d4d4]">
              <input type="checkbox" checked={newInternal} onChange={(e) => setNewInternal(e.target.checked)} />
              Internal only (no external gateway access)
            </label>
          </div>
        </Modal>
      )}
    </div>
  );
}
