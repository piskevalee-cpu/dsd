import { memo, useEffect, useRef, useState, type TouchEvent as ReactTouchEvent } from 'react';
import { distroKey, DISTRO_LOGOS } from '../lib/distros';
import { NotificationBell } from './NotificationControl';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import {
  BellRing,
  Boxes,
  Check,
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  LayoutDashboard,
  LogOut,
  Menu,
  Power,
  RefreshCw,
  Server,
  Settings2,
  SquareTerminal,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useTelemetry } from '../contexts/TelemetryContext';
import { useStatus } from '../contexts/StatusContext';
import { useFileManager } from '../contexts/FileManagerContext';
import { classNames, formatBytes } from '../lib/format';
import { DockerIcon, TailscaleIcon } from './BrandIcons';
import { type IconComponent } from './ui';
import { PowerModal } from './PowerModal';
import { SelfUpdateModal } from './SelfUpdateModal';

interface NavItem {
  to: string;
  label: string;
  icon: IconComponent;
}

const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Monitor',
    items: [
      { to: '/', label: 'Overview', icon: LayoutDashboard },
      { to: '/containers', label: 'Containers & Stacks', icon: Boxes },
      { to: '/appstore', label: 'Docker Hub', icon: DockerIcon },
      { to: '/updates', label: 'Updates', icon: RefreshCw },
    ],
  },
  {
    label: 'System',
    items: [
      { to: '/tailscale', label: 'Tailscale', icon: TailscaleIcon },
      { to: '/infrastructure', label: 'Infrastructure', icon: Server },
      { to: '/files', label: 'Files', icon: FolderOpen },
      { to: '/terminal', label: 'Terminal', icon: SquareTerminal },
      { to: '/alerts', label: 'Alerts', icon: BellRing },
    ],
  },
  {
    label: 'Admin',
    items: [
      { to: '/users', label: 'Services', icon: Users },
      { to: '/settings', label: 'Settings', icon: Settings2 },
    ],
  },
];

/** Bottom-bar categories, in sidebar-group order. Swiping the bar left/right
 *  slides to the next/previous group's sections; "More" always stays pinned. */
const BAR_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Monitor',
    items: [
      { to: '/', label: 'Overview', icon: LayoutDashboard },
      { to: '/containers', label: 'Containers', icon: Boxes },
      { to: '/appstore', label: 'Docker Hub', icon: DockerIcon },
      { to: '/updates', label: 'Updates', icon: RefreshCw },
    ],
  },
  {
    label: 'System',
    items: [
      { to: '/tailscale', label: 'Tailscale', icon: TailscaleIcon },
      { to: '/infrastructure', label: 'Infra', icon: Server },
      { to: '/files', label: 'Files', icon: FolderOpen },
      { to: '/terminal', label: 'Terminal', icon: SquareTerminal },
      { to: '/alerts', label: 'Alerts', icon: BellRing },
    ],
  },
  {
    label: 'Admin',
    items: [
      { to: '/users', label: 'Services', icon: Users },
      { to: '/settings', label: 'Settings', icon: Settings2 },
    ],
  },
];

function HeaderHostStatus() {
  const { snapshot } = useTelemetry();
  useEffect(() => {
    document.title = snapshot?.hostname || 'dsd';
  }, [snapshot?.hostname]);
  return (
    <>
      <span className="mono min-w-0 truncate text-xs font-semibold text-[#ffffff]">
        {snapshot?.hostname || 'DSD'}
      </span>
      <DistroLogo osId={snapshot?.os_id} />
    </>
  );
}

export function Layout() {
  const location = useLocation();
  const { user, authMode, logout } = useAuth();
  const { showTailscale, activeAlerts } = useStatus();

  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('dsd.sidebar.collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [isTouch, setIsTouch] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(pointer: coarse) and (hover: none)').matches;
  });
  const [isNarrow, setIsNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 1024 : false,
  );
  useEffect(() => {
    const mq = window.matchMedia('(pointer: coarse) and (hover: none)');
    const onMq = (e: MediaQueryListEvent) => setIsTouch(e.matches);
    const onResize = () => setIsNarrow(window.innerWidth < 1024);
    mq.addEventListener('change', onMq);
    window.addEventListener('resize', onResize);
    return () => {
      mq.removeEventListener('change', onMq);
      window.removeEventListener('resize', onResize);
    };
  }, []);
  const sidebarCollapsed = !isTouch && (collapsed || isNarrow);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [powerOpen, setPowerOpen] = useState(false);
  const [pullOffset, setPullOffset] = useState(0);
  const [pulling, setPulling] = useState(false);
  const [pullMax, setPullMax] = useState(0);
  const pullStartY = useRef<number | null>(null);
  const [barCategory, setBarCategory] = useState(0);
  const [barDir, setBarDir] = useState<'next' | 'prev'>('next');
  const barTouchStart = useRef<{ x: number; y: number } | null>(null);
  const barSwiped = useRef(false);

  useEffect(() => {
    setMobileOpen(false);
    setPullOffset(0);
    pullStartY.current = null;
  }, [location.pathname]);

  // Keep the bottom bar on the category that owns the current route
  // (a manual swipe only holds until the next navigation).
  useEffect(() => {
    const idx = BAR_GROUPS.findIndex((g) => g.items.some((i) => i.to === location.pathname));
    if (idx >= 0) setBarCategory(idx);
  }, [location.pathname]);

  const barGroup = BAR_GROUPS[barCategory];
  const barItems = barGroup.items.filter((i) => showTailscale || i.to !== '/tailscale');

  const onBarTouchStart = (e: ReactTouchEvent<HTMLElement>) => {
    barTouchStart.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  };
  const onBarTouchEnd = (e: ReactTouchEvent<HTMLElement>) => {
    const start = barTouchStart.current;
    barTouchStart.current = null;
    if (!start) return;
    const dx = e.changedTouches[0].clientX - start.x;
    const dy = e.changedTouches[0].clientY - start.y;
    if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    barSwiped.current = true; // suppress the tap/click that follows the drag
    window.setTimeout(() => {
      barSwiped.current = false;
    }, 400);
    const next = dx < 0;
    setBarDir(next ? 'next' : 'prev');
    setBarCategory((c) => (c + (next ? 1 : -1) + BAR_GROUPS.length) % BAR_GROUPS.length);
  };

  // Pull-to-refresh on the page scroll area: the page itself slides down
  // after a short deadzone, revealing a quiet text-only strip. Pulling ~1/3
  // of the viewport past the deadzone reloads. Touch only, so mouse
  // interaction is unaffected; form fields are left alone.
  const PULL_DEADZONE = 40;
  const onPullStart = (e: ReactTouchEvent<HTMLElement>) => {
    const el = e.currentTarget;
    const target = e.target as HTMLElement;
    if (el.scrollTop <= 0 && !target.closest('input, textarea, select, [contenteditable]')) {
      pullStartY.current = e.touches[0].clientY;
      setPullMax(Math.round(window.innerHeight / 3));
      setPulling(true);
    }
  };
  const onPullMove = (e: ReactTouchEvent<HTMLElement>) => {
    if (pullStartY.current === null || e.currentTarget.scrollTop > 0) return;
    const dy = e.touches[0].clientY - pullStartY.current;
    setPullOffset(dy <= PULL_DEADZONE ? 0 : Math.min(pullMax, dy - PULL_DEADZONE));
  };
  const onPullEnd = () => {
    const shouldReload = pullOffset >= pullMax * 0.9;
    pullStartY.current = null;
    setPulling(false);
    setPullOffset(0);
    if (shouldReload) window.location.reload();
  };

  useEffect(() => {
    try {
      window.localStorage.setItem('dsd.sidebar.collapsed', collapsed ? '1' : '0');
    } catch {
      // ignore
    }
  }, [collapsed]);

  const isFullHeight = location.pathname === '/terminal' || location.pathname === '/files';

  const sidebar = (
    <div className="flex h-full min-h-0 flex-col bg-[#000000]">
      {/* Touch-only drawer header: close */}
      {isTouch && (
        <div className="flex h-14 shrink-0 items-center justify-end border-b border-white/[0.09] px-3">
          <button
            type="button"
            onClick={() => setMobileOpen(false)}
            className="p-2.5 text-[#8c8c8c] transition-colors duration-120 ease-out hover:bg-white/[0.06] hover:text-[#ffffff]"
            aria-label="Close navigation"
          >
            <X className="size-4" />
          </button>
        </div>
      )}

      {/* Navigation with minimal color/border transition */}
      <nav className="scroll-pane min-h-0 flex-1 overflow-y-auto px-3 py-4">
        <div className="space-y-6">
          {NAV_GROUPS.map((group) => (
            <div key={group.label}>
              {group.label === 'Monitor' ? (
                <div
                  className={classNames(
                    'mb-2 flex items-center gap-2',
                    sidebarCollapsed ? 'justify-center px-0' : 'justify-between px-2.5',
                  )}
                >
                  <p className={classNames('text-xs font-semibold text-[#8c8c8c]', sidebarCollapsed && 'hidden')}>
                    {group.label}
                  </p>
                  {!isTouch && (
                    <button
                      type="button"
                      onClick={() => setCollapsed((c) => !c)}
                      className="inline-flex size-6 shrink-0 items-center justify-center text-[#8c8c8c] transition-colors duration-120 ease-out hover:bg-white/[0.06] hover:text-[#ffffff]"
                      title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                      aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                    >
                      {sidebarCollapsed ? <ChevronRight className="size-3.5" /> : <ChevronLeft className="size-3.5" />}
                    </button>
                  )}
                </div>
              ) : (
                <p
                  className={classNames(
                    'mb-2 px-2.5 text-xs font-semibold text-[#8c8c8c]',
                    sidebarCollapsed && 'hidden',
                  )}
                >
                  {group.label}
                </p>
              )}
              <div className="space-y-1">
                {group.items.map((item) => {
                  if (!showTailscale && item.to === '/tailscale') return null;
                  const Icon = item.icon;
                  return (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.to === '/'}
                      title={sidebarCollapsed ? item.label : undefined}
                      className={({ isActive }) =>
                        classNames(
                          'group flex items-center gap-2.5 border px-2.5 text-[13px] transition-[background-color,border-color,color] duration-120 ease-out',
                          isTouch ? 'h-11' : 'h-8',
                          sidebarCollapsed && 'justify-center px-0',
                          isActive
                            ? 'border-white/[0.1] bg-[#1a1a1a] font-semibold text-[#ffffff]'
                            : 'border-transparent font-medium text-[#b3b3b3] hover:bg-white/[0.04] hover:text-[#ffffff]',
                        )
                      }
                    >
                      {({ isActive }) => (
                        <>
                          <Icon
                            className={classNames(
                              'size-4 shrink-0 transition-colors duration-120 ease-out',
                              isActive ? 'text-[#ffffff]' : 'text-[#8c8c8c] group-hover:text-[#ffffff]',
                            )}
                          />
                          <span className={classNames('truncate', sidebarCollapsed && 'hidden')}>{item.label}</span>
                          {item.to === '/alerts' && activeAlerts > 0 && (
                            <span
                              className={classNames(
                                'mono ml-auto text-xs font-semibold text-[#f59ea0]',
                                sidebarCollapsed && 'hidden',
                              )}
                            >
                              {activeAlerts}
                            </span>
                          )}
                        </>
                      )}
                    </NavLink>
                  );
                })}
                {group.label === 'System' && (
                  <button
                    type="button"
                    onClick={() => {
                      setMobileOpen(false);
                      setPowerOpen(true);
                    }}
                    title={sidebarCollapsed ? 'Power' : undefined}
                    className={classNames(
                      'group flex w-full items-center gap-2.5 border border-transparent px-2.5 text-[13px] font-medium text-[#b3b3b3] transition-[background-color,border-color,color] duration-120 ease-out hover:bg-white/[0.04] hover:text-[#ffffff]',
                      isTouch ? 'h-11' : 'h-8',
                      sidebarCollapsed && 'justify-center px-0',
                    )}
                  >
                    <Power className="size-4 shrink-0 text-[#8c8c8c] transition-colors duration-120 ease-out group-hover:text-[#ffffff]" />
                    <span className={classNames('truncate', sidebarCollapsed && 'hidden')}>Power</span>
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </nav>

      {/* Minimal footer (host account name + Log out, no role/pfp) */}
      <div className="shrink-0 border-t border-white/[0.09] p-3">
        <div
          className={classNames(
            'flex items-center gap-2 px-2 py-1',
            sidebarCollapsed && 'justify-center px-0',
          )}
        >
          <p
            className={classNames(
              'min-w-0 flex-1 truncate text-[13px] font-semibold text-[#ffffff]',
              sidebarCollapsed && 'hidden',
            )}
          >
            {user?.username}
          </p>
          {authMode !== 'disabled' && (
            <button
              type="button"
              onClick={() => void logout()}
              title="Log out"
              aria-label="Log out"
              className="flex size-8 shrink-0 items-center justify-center text-[#b3b3b3] transition-colors duration-120 ease-out hover:bg-[#e5484d]/14 hover:text-[#f59ea0]"
            >
              <LogOut className="size-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-[#0a0a0a] text-[#ffffff]">
      {/* Touch-only drawer backdrop */}
      {isTouch && mobileOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/70"
          onClick={() => setMobileOpen(false)}
          aria-hidden
        />
      )}

      {/* Sidebar (touch devices: slide-out drawer from right; desktop: static left rail) */}
      <aside
        className={classNames(
          'z-40 bg-[#000000] transition-[transform,width] duration-180 ease-out',
          isTouch
            ? classNames(
                'fixed inset-y-0 right-0 w-60 border-l border-white/[0.09]',
                mobileOpen ? 'translate-x-0' : 'translate-x-full',
              )
            : classNames(
                'static z-auto shrink-0 border-r border-white/[0.09]',
                sidebarCollapsed ? 'w-16' : 'w-60',
              ),
        )}
      >
        {sidebar}
      </aside>

      {/* Main workspace column */}
      <div className="flex h-full min-w-0 flex-1 flex-col bg-[#0a0a0a]">
        {/* Desktop-only top bar; touch devices use the bottom bar + right-side drawer */}
        {!isTouch && (
          <header className="z-20 flex min-h-14 shrink-0 items-center gap-3 border-b border-white/[0.09] bg-[#0a0a0a] px-3 [padding-top:env(safe-area-inset-top)] sm:px-6">
            <HeaderHostStatus />
            <NotificationBell />
          </header>
        )}

        {isFullHeight ? (
          <main className="min-h-0 flex-1 overflow-hidden">
            <Outlet />
          </main>
        ) : (
          <main
            className="scroll-pane relative min-h-0 flex-1 overflow-y-auto"
            onTouchStart={onPullStart}
            onTouchMove={onPullMove}
            onTouchEnd={onPullEnd}
            onTouchCancel={onPullEnd}
          >
            {pullOffset > 0 && (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center"
                style={{
                  height: pullOffset,
                  paddingTop: Math.max(16, pullOffset * 0.36),
                  opacity: Math.min(1, pullOffset / 80),
                }}
              >
                <span className="text-[11px] font-medium text-[#8c8c8c]">
                  {pullOffset >= pullMax * 0.9 ? 'Release to reload' : 'Reload'}
                </span>
              </div>
            )}
            <div
              key={location.pathname}
              className={classNames(
                'animate-panel-in mx-auto w-full max-w-[1440px] p-3 pb-24 sm:p-6 lg:pb-6',
                !pulling && 'transition-[transform] duration-200 ease-out',
              )}
              style={pullOffset > 0 ? { transform: `translateY(${pullOffset}px)` } : undefined}
            >
              <Outlet />
            </div>
          </main>
        )}

        {/* Mobile bottom tab bar: destinations one tap away, grouped by
            category. Swipe left/right on the bar to slide to the next/
            previous category's sections (animated); "More" stays pinned
            on the right and opens the full drawer (same sidebar as
            desktop) so every feature stays reachable. Also shown on
            full-height pages (Terminal/Files) — the flex column gives
            their content (flex-1 main) the remaining height. */}
        {isTouch && (
          <nav
            aria-label={`Primary — ${barGroup.label}`}
            className="z-20 shrink-0 border-t border-white/[0.09] bg-[#000000] [padding-bottom:env(safe-area-inset-bottom)]"
          >
            <div className="flex">
              <div
                className="min-w-0 flex-1 overflow-hidden"
                onTouchStart={onBarTouchStart}
                onTouchEnd={onBarTouchEnd}
                onClickCapture={(e) => {
                  if (barSwiped.current) {
                    barSwiped.current = false;
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }}
              >
                <div
                  key={barCategory}
                  className={classNames('flex', barDir === 'next' ? 'animate-bar-next' : 'animate-bar-prev')}
                >
                  {barItems.map((item) => {
                    const Icon = item.icon;
                    return (
                      <NavLink
                        key={item.to}
                        to={item.to}
                        end={item.to === '/'}
                        className={({ isActive }) =>
                          classNames(
                            'flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 px-0.5 text-[10px] leading-tight max-[375px]:text-[9px]',
                            isActive
                              ? 'bg-[#1a1a1a] font-semibold text-[#ffffff]'
                              : 'font-medium text-[#8c8c8c] active:bg-white/[0.06] active:text-[#ffffff]',
                          )
                        }
                      >
                        <Icon className="size-5 shrink-0" />
                        <span className="max-w-full truncate">{item.label}</span>
                      </NavLink>
                    );
                  })}
                  {barGroup.label === 'Admin' && (
                    <>
                      <button
                        type="button"
                        onClick={() => setPowerOpen(true)}
                        aria-label="Power options"
                        className="flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 px-0.5 text-[10px] leading-tight font-medium text-[#8c8c8c] active:bg-white/[0.06] active:text-[#ffffff] max-[375px]:text-[9px]"
                      >
                        <Power className="size-5 shrink-0" />
                        <span className="max-w-full truncate">Power</span>
                      </button>
                      <NotificationBell variant="bar" />
                    </>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setMobileOpen(true)}
                aria-label="More navigation"
                className="flex min-h-14 w-14 shrink-0 flex-col items-center justify-center gap-1 border-l border-white/[0.09] px-1 text-[10px] leading-tight font-medium text-[#8c8c8c] active:bg-white/[0.06] active:text-[#ffffff] max-[375px]:w-12 max-[375px]:text-[9px]"
              >
                <Menu className="size-5 shrink-0" />
                More
              </button>
            </div>
          </nav>
        )}
      </div>

      <PowerModal open={powerOpen} onClose={() => setPowerOpen(false)} />

      {(user?.role === 'admin' || user?.role === 'operator') && (
        <SelfUpdateModal isAdmin={user.role === 'admin'} />
      )}

      <GlobalUploadTray />
    </div>
  );
}

const GlobalUploadTray = memo(function GlobalUploadTray() {
  const { uploads, cancelUpload, dismissUpload, clearFinishedUploads } = useFileManager();
  if (uploads.length === 0) return null;
  const activeCount = uploads.filter((u) => u.status === 'uploading').length;
  return (
    <div
      aria-label="Uploads"
      className="fixed bottom-[72px] left-3 right-3 z-50 border border-white/[0.12] bg-[#111111] [padding-bottom:env(safe-area-inset-bottom)] sm:left-auto sm:right-4 sm:w-[360px] lg:bottom-4"
    >
      <div className="flex items-center justify-between border-b border-white/[0.09] px-3 py-2">
        <span className="inline-flex items-center gap-2 text-xs font-medium text-white">
          <Upload className="size-3.5 text-[#60a5fa]" />
          {activeCount > 0 ? `Transferring ${activeCount}` : 'Transfers'}
        </span>
        {activeCount < uploads.length && (
          <button
            type="button"
            onClick={clearFinishedUploads}
            className="text-[11px] text-[#8c8c8c] transition-colors hover:text-white"
          >
            Clear
          </button>
        )}
      </div>
      <div className="scroll-pane max-h-60 divide-y divide-white/[0.06] overflow-y-auto">
        {uploads.map((u) => {
          const pct = u.size > 0 ? Math.min(100, Math.round((u.loaded / u.size) * 100)) : 100;
          return (
            <div key={u.id} className="px-3 py-2 text-xs">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-white" title={`${u.account}:${u.dir}/${u.name}`}>
                  {u.name}
                </span>
                {u.status === 'done' ? (
                  <Check className="size-3.5 shrink-0 text-[#4cc38a]" />
                ) : u.status === 'cancelled' ? (
                  <span className="text-[11px] text-[#8c8c8c]">Cancelled</span>
                ) : u.status === 'error' ? (
                  <span className="text-[11px] text-[#e57376]">Error</span>
                ) : (
                  <span className="tnum shrink-0 text-[11px] text-[#8c8c8c]">
                    {pct}%{u.speedBps > 0 ? ` · ${formatBytes(u.speedBps)}/s` : ''}
                  </span>
                )}
                <button
                  type="button"
                  aria-label={u.status === 'uploading' ? `Cancel ${u.name}` : `Dismiss ${u.name}`}
                  onClick={() => (u.status === 'uploading' ? cancelUpload(u.id) : dismissUpload(u.id))}
                  className="inline-flex size-8 shrink-0 items-center justify-center text-[#8c8c8c] hover:text-white"
                >
                  <X className="size-3" />
                </button>
              </div>
              {u.status === 'uploading' && (
                <div className="mt-1.5 h-[2px] w-full bg-white/[0.08]">
                  <div className="h-full bg-[#2563eb]" style={{ width: `${pct}%` }} />
                </div>
              )}
              {u.error && <p className="mt-1 truncate text-[11px] text-[#e57376]">{u.error}</p>}
            </div>
          );
        })}
      </div>
    </div>
  );
});

function DistroLogo({ osId }: { osId?: string }) {
  const key = distroKey(osId);
  if (!key) return null;
  const logo = DISTRO_LOGOS[key];
  return (
    <svg viewBox="0 0 24 24" className="size-[18px] shrink-0" fill={logo.color} role="img" aria-label={`${key} logo`}>
      <path d={logo.path} />
    </svg>
  );
}
