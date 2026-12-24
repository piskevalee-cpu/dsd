import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Container,
  FolderOpen,
  KeyRound,
  Layers,
  RefreshCw,
  Search,
  Server,
  Terminal,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import { api, getErrorMessage } from '../lib/api';
import {
  classNames,
  shortId,
} from '../lib/format';
import { containerStateTone } from '../lib/container';
import type {
  ContainerInfo,
  HostUser,
  HostUserServices,
  ShellOption,
  SystemdUnit,
} from '../types';
import { useAuth } from '../contexts/AuthContext';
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
  StatusDot,
  Toggle,
} from '../components/ui';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/Confirm';
import { SudoPasswordModal } from '../components/SudoPasswordModal';

export function UsersPage() {
  return (
    <div className="space-y-5">
      <PageHeader title="Services" />
      <HostUsersTab />
    </div>
  );
}

/* ================================================================== */
/* Host Linux users                                                    */
/* ================================================================== */

const FALLBACK_SHELLS: ShellOption[] = ['/bin/bash', '/bin/zsh', '/bin/fish', '/bin/sh', '/usr/sbin/nologin'].map((p) => ({
  name: p.split('/').pop() ?? p,
  path: p,
  installed: true,
  installable: false,
  package: '',
}));

function HostUsersTab() {
  const navigate = useNavigate();
  const toast = useToast();
  const { user: me } = useAuth();
  const [users, setUsers] = useState<HostUser[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lingerBusy, setLingerBusy] = useState<Record<string, boolean>>({});
  const [addOpen, setAddOpen] = useState(false);
  const [servicesUser, setServicesUser] = useState<HostUser | null>(null);
  const [query, setQuery] = useState('');
  const [privileged, setPrivileged] = useState(false);
  const [currentUid, setCurrentUid] = useState<number | null>(null);
  const [deleteUser, setDeleteUser] = useState<HostUser | null>(null);

  const isAdmin = me?.role === 'admin';

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api<{ users: HostUser[]; privileged?: boolean; current_uid?: number }>('/api/users/host');
      setUsers(res.users ?? []);
      setPrivileged(Boolean(res.privileged));
      setCurrentUid(res.current_uid ?? null);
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

  const toggleLinger = async (u: HostUser, enabled: boolean) => {
    setLingerBusy((prev) => ({ ...prev, [u.username]: true }));
    try {
      await api(`/api/users/host/${encodeURIComponent(u.username)}/linger`, {
        method: 'POST',
        body: { enabled },
      });
      setUsers((prev) =>
        prev ? prev.map((x) => (x.username === u.username ? { ...x, linger: enabled } : x)) : prev,
      );
      toast.success(
        enabled ? `Linger enabled for ${u.username}` : `Linger disabled for ${u.username}`,
        enabled
          ? 'User services can keep running without an active login session.'
          : 'User services will stop when the last session ends.',
      );
    } catch (err) {
      toast.error('Could not change linger', getErrorMessage(err));
    } finally {
      setLingerBusy((prev) => {
        const next = { ...prev };
        delete next[u.username];
        return next;
      });
    }
  };

  const canDelete = (u: HostUser) => u.uid >= 1000 && u.uid !== currentUid;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return users ?? [];
    return (users ?? []).filter((u) =>
      [u.username, String(u.uid), u.home, u.shell, ...(u.groups ?? [])].join(' ').toLowerCase().includes(q),
    );
  }, [users, query]);

  const stats = useMemo(() => {
    const list = users ?? [];
    return {
      total: list.length,
      linger: list.filter((u) => u.linger).length,
      sockets: list.filter((u) => u.has_podman_socket).length,
      keys: list.reduce((sum, u) => sum + (u.ssh_keys_count ?? 0), 0),
    };
  }, [users]);

  return (
    <div className="space-y-4">
      <Card className="flex flex-col gap-3 p-3.5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-1 flex-wrap items-center gap-3">
          <div className="relative min-w-[200px] flex-1 lg:max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#8c8c8c]" />
            <input
              className="input h-8 pl-8 text-xs"
              placeholder="Filter"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Filter host users"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[#8c8c8c]">
            <Badge tone="zinc">{stats.total} users</Badge>
            <Badge tone="cyan">{stats.linger} linger</Badge>
            <Badge tone="violet">{stats.sockets} Podman sockets</Badge>
            <Badge tone="zinc">{stats.keys} SSH keys</Badge>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <IconButton label="Reload host users" icon={RefreshCw} loading={refreshing} onClick={refresh} />
          <Button
            variant="primary"
            size="sm"
            icon={UserPlus}
            disabled={!isAdmin}
            title={isAdmin ? undefined : 'Admin role required to create Linux users'}
            onClick={() => setAddOpen(true)}
          >
            Add Linux User
          </Button>
        </div>
      </Card>

      {error && !users && (
        <Notice
          tone="rose"
          action={
            <Button size="sm" variant="secondary" icon={RefreshCw} onClick={() => void load()}>
              Retry
            </Button>
          }
        >
          Could not load host users: {error}
        </Notice>
      )}

      {loading && !users ? (
        <Card className="space-y-3 p-5">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </Card>
      ) : !users || users.length === 0 ? (
        <EmptyState
          icon={Users}
          title="No host users found"
          action={
            <Button variant="primary" size="sm" icon={UserPlus} disabled={!isAdmin} onClick={() => setAddOpen(true)}>
              Add Linux User
            </Button>
          }
        />
      ) : filtered.length === 0 ? (
        <EmptyState icon={Search} title="No users match your filter" />
      ) : (
        <>
          {/* Desktop table */}
          <Card className="hidden overflow-hidden lg:block">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1000px] text-left text-sm">
                <thead>
                  <tr className="border-b border-white/[0.07] bg-white/[0.02] text-xs text-[#8c8c8c]">
                    <th className="px-4 py-2.5 font-semibold">User</th>
                    <th className="px-3 py-2.5 font-semibold">UID / GID</th>
                    <th className="px-3 py-2.5 font-semibold">Groups</th>
                    <th className="px-3 py-2.5 font-semibold">SSH keys</th>
                    <th className="px-3 py-2.5 font-semibold">Podman socket</th>
                    <th className="px-3 py-2.5 font-semibold">Linger</th>
                    <th className="px-3 py-2.5 text-right font-semibold">Services</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {filtered.map((u) => (
                    <tr key={u.username} className="transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-white/[0.025]">
                      <td className="max-w-[240px] px-4 py-3">
                        <div className="min-w-0">
                          <p className="truncate font-semibold text-[#ffffff]">{u.username}</p>
                          <p className="truncate font-mono text-[11px] text-[#8c8c8c]" title={u.home}>
                            {u.home}
                          </p>
                        </div>
                      </td>
                      <td className="px-3 py-3 align-top font-mono text-xs text-[#d4d4d4]">
                        {u.uid} / {u.gid}
                        <p className="mt-0.5 truncate text-[11px] text-[#8c8c8c]" title={u.shell}>
                          {u.shell}
                        </p>
                      </td>
                      <td className="max-w-[200px] px-3 py-3 align-top">
                        <GroupChips groups={u.groups ?? []} />
                      </td>
                      <td className="px-3 py-3 align-top">
                        <Badge tone={u.ssh_keys_count > 0 ? 'cyan' : 'zinc'}>
                          <KeyRound className="size-3" />
                          {u.ssh_keys_count}
                        </Badge>
                      </td>
                      <td className="px-3 py-3 align-top">
                        <Badge tone={u.has_podman_socket ? 'violet' : 'zinc'}>
                          {u.has_podman_socket ? 'Socket ready' : 'None'}
                        </Badge>
                      </td>
                      <td className="px-3 py-3 align-top">
                        <div className="flex items-center gap-2">
                          <Toggle
                            size="sm"
                            checked={u.linger}
                            onChange={(next) => void toggleLinger(u, next)}
                            disabled={!isAdmin || Boolean(lingerBusy[u.username])}
                            label={`Toggle linger for ${u.username}`}
                          />
                          <span className={classNames('text-[11px]', u.linger ? 'text-emerald-300' : 'text-[#8c8c8c]')}>
                            {lingerBusy[u.username] ? '…' : u.linger ? 'Enabled' : 'Disabled'}
                          </span>
                        </div>
                      </td>
                      <td className="px-3 py-3 text-right align-top">
                        <div className="flex items-center justify-end gap-1.5">
                          <IconButton
                            label={`Browse files for ${u.username}`}
                            icon={FolderOpen}
                            onClick={() => navigate(`/files?account=${encodeURIComponent(u.username)}`)}
                          />
                          <Button size="sm" variant="secondary" icon={Layers} onClick={() => setServicesUser(u)}>
                            Inspect
                          </Button>
                          {isAdmin && canDelete(u) && (
                            <IconButton label={`Delete ${u.username}`} icon={Trash2} tone="danger" onClick={() => setDeleteUser(u)} />
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          {/* Mobile cards */}
          <div className="space-y-3 lg:hidden">
            {filtered.map((u) => (
              <Card key={u.username} className="p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-[#ffffff]">{u.username}</p>
                    <p className="truncate font-mono text-[11px] text-[#8c8c8c]">
                      uid {u.uid} · gid {u.gid}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <IconButton
                      label={`Browse files for ${u.username}`}
                      icon={FolderOpen}
                      onClick={() => navigate(`/files?account=${encodeURIComponent(u.username)}`)}
                    />
                    <Button size="sm" variant="secondary" icon={Layers} onClick={() => setServicesUser(u)}>
                      Inspect
                    </Button>
                    {isAdmin && canDelete(u) && (
                      <IconButton label={`Delete ${u.username}`} icon={Trash2} tone="danger" onClick={() => setDeleteUser(u)} />
                    )}
                  </div>
                </div>
                <p className="mt-2 truncate font-mono text-[11px] text-[#8c8c8c]">{u.home}</p>
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  <Badge tone={u.ssh_keys_count > 0 ? 'cyan' : 'zinc'}>
                    <KeyRound className="size-3" />
                    {u.ssh_keys_count} SSH keys
                  </Badge>
                  <Badge tone={u.has_podman_socket ? 'violet' : 'zinc'}>
                    {u.has_podman_socket ? 'Podman socket' : 'No socket'}
                  </Badge>
                  <Badge tone={u.linger ? 'emerald' : 'zinc'}>{u.linger ? 'Linger on' : 'Linger off'}</Badge>
                </div>
                <div className="mt-2.5">
                  <GroupChips groups={u.groups ?? []} />
                </div>
                <div className="mt-3 flex items-center justify-between gap-2 border-t border-white/[0.06] pt-3">
                  <span className="text-[11px] text-[#8c8c8c]">Enable linger (boot-time user services)</span>
                  <Toggle
                    size="sm"
                    checked={u.linger}
                    onChange={(next) => void toggleLinger(u, next)}
                    disabled={!isAdmin || Boolean(lingerBusy[u.username])}
                    label={`Toggle linger for ${u.username}`}
                  />
                </div>
              </Card>
            ))}
          </div>
        </>
      )}

      {addOpen && (
        <AddHostUserModal
          onClose={() => setAddOpen(false)}
          onCreated={() => {
            void load(true);
          }}
        />
      )}

      {deleteUser && (
        <DeleteHostUserModal
          user={deleteUser}
          privileged={privileged}
          onClose={() => setDeleteUser(null)}
          onDeleted={() => {
            void load(true);
          }}
        />
      )}

      {servicesUser && (
        <UserServicesDrawer user={servicesUser} onClose={() => setServicesUser(null)} />
      )}
    </div>
  );
}

function GroupChips({ groups }: { groups: string[] }) {
  if (!groups || groups.length === 0) return <span className="text-xs text-[#8c8c8c]">—</span>;
  const shown = groups.slice(0, 3);
  return (
    <div className="flex flex-wrap gap-1" title={groups.join(', ')}>
      {shown.map((g) => (
        <span
          key={g}
          className="rounded-md border border-white/10 bg-white/[0.03] px-1.5 py-0.5 font-mono text-[11px] text-[#b3b3b3]"
        >
          {g}
        </span>
      ))}
      {groups.length > shown.length && (
        <span className="rounded-md border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[11px] text-[#8c8c8c]">
          +{groups.length - shown.length}
        </span>
      )}
    </div>
  );
}

function AddHostUserModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: () => void;
}) {
  const toast = useToast();
  const [username, setUsername] = useState('');
  const [shell, setShell] = useState('/bin/bash');
  const [groupsText, setGroupsText] = useState('');
  const [enableLinger, setEnableLinger] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = useConfirm();
  const [shells, setShells] = useState<ShellOption[]>(FALLBACK_SHELLS);
  const [privileged, setPrivileged] = useState(false);
  const [installTarget, setInstallTarget] = useState<ShellOption | null>(null);

  const loadShells = useCallback(async () => {
    try {
      const res = await api<{ shells: ShellOption[]; privileged?: boolean }>('/api/users/host/shells');
      if (res.shells?.length) {
        setShells(res.shells);
        setShell((cur) => (res.shells.some((x) => x.path === cur) ? cur : (res.shells.find((x) => x.name === 'bash')?.path ?? res.shells[0].path)));
      }
      setPrivileged(Boolean(res.privileged));
    } catch {
      // keep the static fallback list
    }
  }, []);

  useEffect(() => {
    void loadShells();
  }, [loadShells]);

  const createUser = async (name: string, groups: string[], sudoPassword?: string) => {
    setSaving(true);
    try {
      await api('/api/users/host', {
        method: 'POST',
        suppressUnauthorized: true,
        body: { username: name, shell: shell || null, groups, enable_linger: enableLinger, sudo_password: sudoPassword || undefined },
      });
      toast.success(`Linux user "${name}" created`, enableLinger ? 'Linger enabled for boot-time services.' : undefined);
      onCreated();
      onClose();
    } catch (err) {
      const msg = getErrorMessage(err);
      setError(msg);
      toast.error('Could not create Linux user', msg);
    } finally {
      setSaving(false);
    }
  };

  const installShell = async (target: ShellOption, sudoPassword?: string) => {
    const res = await api<{ path: string }>('/api/users/host/shells/install', {
      method: 'POST',
      suppressUnauthorized: true,
      body: { shell: target.name, sudo_password: sudoPassword || undefined },
    });
    toast.success(`${target.name} installed`, res.path);
    setShell(res.path);
    await loadShells();
    return res.path;
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const name = username.trim();
    if (!name) {
      setError('Enter a username');
      return;
    }
    if (!/^[a-z_][a-z0-9_-]*$/.test(name)) {
      setError('Start with a lowercase letter or underscore — lowercase letters, digits, dashes, underscores only');
      return;
    }
    const groups = Array.from(
      new Set(
        groupsText
          .split(',')
          .map((g) => g.trim())
          .filter(Boolean),
      ),
    );
    const selected = shells.find((x) => x.path === shell);
    if (selected && !selected.installed) {
      if (!selected.installable) {
        setError(`${selected.path} is not installed and cannot be installed from DSD`);
        return;
      }
      if (privileged) {
        const ok = await confirm({
          title: `Install ${selected.name}?`,
          description: `${selected.path} is not installed on this host. Install the "${selected.package}" package now?`,
          confirmLabel: `Install ${selected.name}`,
        });
        if (!ok) return;
        setSaving(true);
        try {
          await installShell(selected);
        } catch (err) {
          const msg = getErrorMessage(err);
          setError(msg);
          toast.error(`Could not install ${selected.name}`, msg);
          setSaving(false);
          return;
        }
        setSaving(false);
        await createUser(name, groups);
      } else {
        setInstallTarget(selected);
      }
      return;
    }
    await createUser(name, groups);
  };

  const parsedGroups = () =>
    Array.from(new Set(groupsText.split(',').map((g) => g.trim()).filter(Boolean)));

  return (
    <Modal
      open
      onClose={onClose}
      title="Add Linux User"
      icon={UserPlus}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="add-host-user-form" loading={saving}>
            Create User
          </Button>
        </>
      }
    >
      <form id="add-host-user-form" onSubmit={onSubmit} className="space-y-4">
        <Field label="Username" htmlFor="host-username">
          <input
            id="host-username"
            className="input mono"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="e.g. media"
            autoFocus
            autoComplete="off"
            disabled={saving}
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Login shell" htmlFor="host-shell">
            <select
              id="host-shell"
              className="input mono"
              value={shell}
              onChange={(e) => setShell(e.target.value)}
              disabled={saving}
            >
              {shells.map((s) => (
                <option key={s.path} value={s.path}>
                  {s.path}
                  {s.installed ? '' : ' (not installed)'}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Groups (comma-separated)" htmlFor="host-groups" hint="e.g. wheel, docker, video">
            <input
              id="host-groups"
              className="input mono"
              value={groupsText}
              onChange={(e) => setGroupsText(e.target.value)}
              placeholder="wheel, video"
              disabled={saving}
            />
          </Field>
        </div>

        <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3">
          <div>
            <p className="text-sm font-semibold text-[#ffffff]">Enable linger</p>
            <p className="mt-0.5 text-xs text-[#8c8c8c]">
              Keep this user's rootless services running without an active login session.
            </p>
          </div>
          <Toggle checked={enableLinger} onChange={setEnableLinger} label="Enable linger" disabled={saving} />
        </div>

        <Notice tone="zinc" icon={KeyRound}>
          The account is created without a password. Add SSH keys or set one on the host with{' '}
          <span className="font-mono text-[#d4d4d4]">passwd {username.trim() || '<user>'}</span>.
        </Notice>

        {error && <Notice tone="rose">{error}</Notice>}
      </form>

      <SudoPasswordModal
        open={installTarget !== null}
        title={`Install ${installTarget?.name ?? 'shell'}?`}
        description={`${installTarget?.path ?? 'This shell'} is not installed on this host. Enter the sudo password to install the "${installTarget?.package ?? ''}" package, then the user will be created.`}
        confirmLabel="Install and create user"
        onClose={() => setInstallTarget(null)}
        onSubmit={async (pw) => {
          if (!installTarget) return;
          await installShell(installTarget, pw);
          setInstallTarget(null);
          await createUser(username.trim(), parsedGroups(), pw);
        }}
      />
    </Modal>
  );
}

function DeleteHostUserModal({
  user,
  privileged,
  onClose,
  onDeleted,
}: {
  user: HostUser;
  privileged: boolean;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const toast = useToast();
  const needsPassword = !privileged || Boolean(user.is_sudoer);
  const [password, setPassword] = useState('');
  const [removeHome, setRemoveHome] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (confirmName.trim() !== user.username) {
      setError('Type the username to confirm');
      return;
    }
    if (needsPassword && !password) {
      setError('Enter the sudo password');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api(`/api/users/host/${encodeURIComponent(user.username)}/delete`, {
        method: 'POST',
        suppressUnauthorized: true,
        body: { sudo_password: password || undefined, remove_home: removeHome },
      });
      setPassword('');
      toast.success(`Linux user "${user.username}" deleted`, removeHome ? 'Home directory removed.' : 'Home directory kept.');
      onDeleted();
      onClose();
    } catch (err) {
      const msg = getErrorMessage(err);
      setError(msg);
      toast.error('Could not delete Linux user', msg);
    } finally {
      setBusy(false);
      setPassword('');
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={`Delete ${user.username}`}
      icon={Trash2}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" type="submit" form="delete-host-user-form" loading={busy}>
            Delete user
          </Button>
        </>
      }
    >
      <form id="delete-host-user-form" onSubmit={(e) => void submit(e)} className="space-y-4">
        <p className="text-xs text-[#b3b3b3]">
          This removes the Linux account <span className="font-mono text-[#ffffff]">{user.username}</span> (uid {user.uid}),
          ends its sessions and disables linger. Its rootless containers will stop.
        </p>
        {user.is_sudoer && (
          <Notice tone="amber">This account has sudo rights ({(user.groups ?? []).filter((g) => ['sudo', 'wheel', 'admin'].includes(g)).join(', ')}).</Notice>
        )}
        <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3">
          <div>
            <p className="text-sm font-semibold text-[#ffffff]">Delete home directory</p>
            <p className="mt-0.5 text-xs text-[#8c8c8c]">Permanently removes {user.home}</p>
          </div>
          <Toggle checked={removeHome} onChange={setRemoveHome} label="Delete home directory" disabled={busy} />
        </div>
        {needsPassword && (
          <Field label="Sudo password" htmlFor="delete-sudo-password" hint="Required to remove this account">
            <input
              id="delete-sudo-password"
              type="password"
              className="input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              disabled={busy}
            />
          </Field>
        )}
        <Field label={`Type "${user.username}" to confirm`} htmlFor="delete-confirm-name">
          <input
            id="delete-confirm-name"
            className="input mono"
            value={confirmName}
            onChange={(e) => setConfirmName(e.target.value)}
            autoComplete="off"
            disabled={busy}
          />
        </Field>
        {error && <Notice tone="rose">{error}</Notice>}
      </form>
    </Modal>
  );
}

function UserServicesDrawer({ user, onClose }: { user: HostUser; onClose: () => void }) {
  const navigate = useNavigate();
  const [data, setData] = useState<HostUserServices | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api<HostUserServices>(`/api/users/host/${encodeURIComponent(user.username)}/services`);
      setData({
        podman_containers: res.podman_containers ?? [],
        systemd_user_units: res.systemd_user_units ?? [],
      });
      setError(null);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [user.username]);

  useEffect(() => {
    void load();
  }, [load]);

  const openShell = (c: ContainerInfo) => {
    navigate(
      `/terminal?mode=container&runtime_id=${encodeURIComponent(c.runtime_id)}&container_id=${encodeURIComponent(c.id)}&name=${encodeURIComponent(c.name)}`,
    );
  };

  return (
    <Drawer
      open
      onClose={onClose}
      title={`Services · ${user.username}`}
      subtitle={`Rootless Podman containers and systemd --user units · UID ${user.uid}`}
      icon={Layers}
      width="max-w-3xl"
    >
      <div className="space-y-6 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1.5">
            <Badge tone={user.has_podman_socket ? 'violet' : 'zinc'}>
              {user.has_podman_socket ? 'Podman socket active' : 'No Podman socket'}
            </Badge>
            <Badge tone={user.linger ? 'emerald' : 'zinc'}>{user.linger ? 'Linger enabled' : 'Linger disabled'}</Badge>
            <Badge tone="zinc">
              <KeyRound className="size-3" />
              {user.ssh_keys_count} SSH keys
            </Badge>
            <Badge tone="zinc" className="font-mono">
              {user.shell}
            </Badge>
          </div>
          <IconButton
            tone="default"
            size="sm"
            label="Refresh"
            icon={RefreshCw}
            loading={loading}
            onClick={() => void load()}
          />
        </div>

        {error && <Notice tone="rose">Could not load user services: {error}</Notice>}

        <section>
          <h3 className="mb-2.5 flex items-center gap-2 text-sm font-semibold text-[#ffffff]">
            <Container className="size-4 text-[#b3b3b3]" />
            Rootless Podman containers
            <Badge tone="zinc">{data?.podman_containers.length ?? 0}</Badge>
          </h3>
          {loading && !data ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <Skeleton className="h-28 rounded-xl" />
              <Skeleton className="h-28 rounded-xl" />
            </div>
          ) : !data || data.podman_containers.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/10 bg-white/[0.015] px-4 py-5 text-xs leading-relaxed text-[#8c8c8c]">
              {user.has_podman_socket
                ? 'No rootless containers for this user'
                : 'No active rootless Podman socket for this user'}
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {data.podman_containers.map((c) => {
                return (
                  <div key={`${c.runtime_id}:${c.id}`} className="rounded-xl border border-white/[0.07] bg-[#0a0a0a] p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-[#ffffff]">{c.name}</p>
                        <p className="mt-0.5 truncate font-mono text-[11px] text-[#8c8c8c]" title={c.image}>
                          {c.image}
                        </p>
                      </div>
                      <Badge tone={containerStateTone(c.state)} dot>
                        <span className="capitalize">{c.state}</span>
                      </Badge>
                    </div>
                    <p className="mt-2 truncate text-[11px] text-[#8c8c8c]" title={c.status}>
                      {c.status || '—'}
                    </p>
                    {(c.ports ?? []).length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {c.ports.slice(0, 3).map((p) => (
                          <span
                            key={p}
                            className="rounded border border-white/10 bg-[#000000] px-1.5 py-0.5 font-mono text-[11px] text-[#b3b3b3]"
                          >
                            {p}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="mt-3 flex items-center justify-between gap-2 border-t border-white/[0.06] pt-2.5">
                      <span className="font-mono text-[11px] text-[#8c8c8c]" title={c.id}>
                        {shortId(c.id, 12)} · {c.runtime_id}
                      </span>
                      <Button size="xs" variant="secondary" icon={Terminal} onClick={() => openShell(c)}>
                        Shell
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section>
          <h3 className="mb-2.5 flex items-center gap-2 text-sm font-semibold text-[#ffffff]">
            <Server className="size-4 text-[#b3b3b3]" />
            systemd --user units
            <Badge tone="zinc">{data?.systemd_user_units.length ?? 0}</Badge>
          </h3>
          {loading && !data ? (
            <Skeleton className="h-32 w-full rounded-xl" />
          ) : !data || data.systemd_user_units.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/10 bg-white/[0.015] px-4 py-5 text-xs leading-relaxed text-[#8c8c8c]">
              No user systemd units for this account
            </div>
          ) : (
            <div className="space-y-1.5">
              {data.systemd_user_units.map((unit) => (
                <UserUnitRow key={unit.name} unit={unit} />
              ))}
            </div>
          )}
        </section>
      </div>
    </Drawer>
  );
}

function unitTone(active: string): 'emerald' | 'rose' | 'amber' | 'zinc' {
  const a = active.toLowerCase();
  if (a === 'active') return 'emerald';
  if (a === 'failed') return 'rose';
  if (a === 'activating' || a === 'deactivating' || a === 'reloading') return 'amber';
  return 'zinc';
}

function UserUnitRow({ unit }: { unit: SystemdUnit }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3.5 py-2.5">
      <StatusDot
        status={unit.active === 'active' ? 'up' : unit.active === 'failed' ? 'down' : 'unknown'}
      />
      <div className="min-w-0 flex-1">
        <p className="truncate font-mono text-xs text-[#ffffff]">{unit.name}</p>
        <p className="truncate text-[11px] text-[#8c8c8c]">{unit.description || unit.load}</p>
      </div>
      <Badge tone={unitTone(unit.active)}>
        {unit.active} · {unit.sub}
      </Badge>
    </div>
  );
}
