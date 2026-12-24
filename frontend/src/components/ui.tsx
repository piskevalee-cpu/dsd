import {
  type ButtonHTMLAttributes,
  type ComponentType,
  type HTMLAttributes,
  type ReactNode,
  useEffect,
  useId,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Inbox, LoaderCircle, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import { classNames } from '../lib/format';

export type IconComponent = LucideIcon | ComponentType<{ className?: string }>;
/* ------------------------------------------------------------------ */

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'outline' | 'cyan';
type ButtonSize = 'xs' | 'sm' | 'md';

const buttonVariants: Record<ButtonVariant, string> = {
  primary:
    'border border-transparent bg-[#2563eb] text-[#ffffff] inset-shadow-[0_1px_0_rgba(255,255,255,0.28)] hover:bg-[#3b82f6] active:scale-[0.98] font-semibold',
  secondary:
    'border border-white/[0.12] bg-[#1a1a1a] text-[#ffffff] inset-shadow-[0_1px_0_rgba(255,255,255,0.06)] hover:border-white/[0.2] hover:bg-[#262626] active:scale-[0.98] font-semibold',
  ghost:
    'border border-transparent text-[#b3b3b3] hover:bg-white/[0.06] hover:text-[#ffffff] active:scale-[0.98] font-medium',
  danger:
    'border border-white/[0.12] bg-[#e5484d]/14 text-[#f59ea0] hover:border-white/[0.22] hover:bg-[#e5484d]/22 active:scale-[0.98] font-semibold',
  outline:
    'border border-white/[0.14] bg-transparent text-[#ffffff] hover:bg-white/[0.06] active:scale-[0.98] font-semibold',
  cyan:
    'border border-white/[0.12] bg-[#2563eb]/16 text-[#60a5fa] hover:bg-[#2563eb]/24 active:scale-[0.98] font-semibold',
};

const buttonSizes: Record<ButtonSize, string> = {
  xs: 'h-7 gap-1.5 px-2 text-xs',
  sm: 'h-8 gap-1.5 px-3 text-xs',
  md: 'h-8 gap-1.5 px-3 text-sm',
};

export function buttonClasses(variant: ButtonVariant = 'secondary', size: ButtonSize = 'md', extra?: string): string {
  return classNames(
    'inline-flex select-none items-center justify-center whitespace-nowrap transition-[background-color,border-color,color,opacity,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] disabled:pointer-events-none disabled:opacity-50',
    buttonVariants[variant],
    buttonSizes[size],
    extra,
  );
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: LucideIcon;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon: Icon,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={buttonClasses(variant, size, className)}
      {...rest}
    >
      {loading ? (
        <LoaderCircle className="size-3.5 animate-spin" />
      ) : Icon ? (
        <Icon className={size === 'xs' ? 'size-3.5' : 'size-4'} />
      ) : null}
      {children}
    </button>
  );
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  icon: LucideIcon;
  tone?: 'default' | 'danger' | 'success' | 'ghost';
  size?: 'sm' | 'md';
  loading?: boolean;
}

export function IconButton({
  label,
  icon: Icon,
  tone = 'ghost',
  size = 'sm',
  loading = false,
  className,
  disabled,
  type = 'button',
  ...rest
}: IconButtonProps) {
  const tones = {
    default: 'border border-white/[0.12] bg-[#1a1a1a] text-[#ffffff] hover:bg-[#262626]',
    ghost: 'text-[#8c8c8c] hover:bg-white/[0.06] hover:text-[#ffffff]',
    danger: 'text-[#8c8c8c] hover:bg-[#e5484d]/16 hover:text-[#f59ea0]',
    success: 'text-[#8c8c8c] hover:bg-[#4cc38a]/16 hover:text-[#7de0b0]',
  };
  return (
    <button
      type={type}
      title={label}
      aria-label={label}
      disabled={disabled || loading}
      className={classNames(
        'inline-flex shrink-0 items-center justify-center transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] disabled:pointer-events-none disabled:opacity-40',
        size === 'sm' ? 'size-8' : 'size-9',
        tones[tone],
        className,
      )}
      {...rest}
    >
      {loading ? (
        <LoaderCircle className="size-4 animate-spin" />
      ) : (
        <Icon className="size-4" />
      )}
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Badges / status                                                     */
/* ------------------------------------------------------------------ */

export type BadgeTone = 'zinc' | 'emerald' | 'cyan' | 'amber' | 'rose' | 'violet' | 'brand' | 'sky';

const badgeTones: Record<BadgeTone, string> = {
  zinc: 'border-white/[0.1] bg-[#0a0a0a] text-[#b3b3b3]',
  emerald: 'border-transparent bg-transparent px-0 text-[#7de0b0]',
  cyan: 'border-transparent bg-transparent px-0 text-[#b3b3b3]',
  amber: 'border-transparent bg-transparent px-0 text-[#e0a542]',
  rose: 'border-transparent bg-transparent px-0 text-[#e57376]',
  violet: 'border-transparent bg-transparent px-0 text-[#b3b3b3]',
  brand: 'border-transparent bg-[#2563eb]/18 text-[#93c5fd]',
  sky: 'border-transparent bg-transparent px-0 text-[#b3b3b3]',
};

const dotTones: Record<BadgeTone, string> = {
  zinc: 'bg-[#8c8c8c]',
  emerald: 'bg-[#4cc38a]',
  cyan: 'bg-[#b3b3b3]',
  amber: 'bg-[#e0a542]',
  rose: 'bg-[#e5484d]',
  violet: 'bg-[#b3b3b3]',
  brand: 'bg-[#2563eb]',
  sky: 'bg-[#b3b3b3]',
};

function extractBadgeLabel(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node).trim();
  if (Array.isArray(node)) return node.map(extractBadgeLabel).filter(Boolean).join(' ').trim();
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: ReactNode } }).props;
    return extractBadgeLabel(props?.children);
  }
  return '';
}

export function Badge({
  tone = 'zinc',
  dot = false,
  className,
  children,
}: {
  tone?: BadgeTone;
  dot?: boolean;
  className?: string;
  children: ReactNode;
}) {
  if (dot) {
    const label = extractBadgeLabel(children) || 'Status';
    return (
      <span
        role="img"
        title={label}
        aria-label={label}
        className={classNames(
          'inline-block size-2 shrink-0 align-middle',
          dotTones[tone],
          className,
        )}
      />
    );
  }
  return (
    <span
      className={classNames(
        'inline-flex items-center gap-1.5 whitespace-nowrap border px-1.5 py-0.5 text-[11px] font-semibold leading-4',
        badgeTones[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function StatusDot({
  status,
  label,
  className,
}: {
  status: 'up' | 'down' | 'unknown' | 'warning' | 'info';
  label?: string;
  className?: string;
}) {
  const color = {
    up: 'bg-[#3ea376]',
    down: 'bg-[#e5484d]',
    unknown: 'bg-[#8c8c8c]',
    warning: 'bg-[#e0a542]',
    info: 'bg-[#2563eb]',
  }[status];
  const fallback = {
    up: 'Online',
    down: 'Offline',
    unknown: 'Unknown',
    warning: 'Warning',
    info: 'Info',
  }[status];
  const title = label ?? fallback;
  return (
    <span
      role="img"
      title={title}
      aria-label={title}
      className={classNames('inline-block size-2 shrink-0', color, className)}
    />
  );
}

export function EngineBadge({ engine, className }: { engine: string; className?: string }) {
  const isPodman = engine === 'podman';
  return (
    <Badge tone="zinc" className={className}>
      <span className="font-mono text-[11px]">{isPodman ? 'Podman' : 'Docker'}</span>
    </Badge>
  );
}

export function RoleBadge({ role }: { role: string }) {
  const tone: BadgeTone = role === 'admin' ? 'brand' : role === 'operator' ? 'cyan' : 'zinc';
  return (
    <Badge tone={tone} className="capitalize">
      {role}
    </Badge>
  );
}

/* ------------------------------------------------------------------ */
/* Surfaces                                                            */
/* ------------------------------------------------------------------ */

export function Card({
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={classNames('card', className)} {...rest}>
      {children}
    </div>
  );
}

export function SectionTitle({
  title,
  actions,
  className,
}: {
  title: string;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={classNames('flex flex-wrap items-center justify-between gap-3', className)}>
      <h2 className="min-w-0 text-sm font-semibold text-[#ffffff]">{title}</h2>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function PageHeader({
  title,
  actions,
}: {
  title: string;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] pb-3 sm:mb-6 sm:gap-4 sm:pb-4">
      <h1 className="min-w-0 text-xl font-semibold leading-tight tracking-[-0.015em] text-[#ffffff] sm:text-2xl">{title}</h1>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle className={classNames('size-4 animate-spin text-[#8c8c8c]', className)} />;
}

export function EmptyState({
  icon: Icon = Inbox,
  title,
  action,
  className,
}: {
  icon?: IconComponent;
  title: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={classNames(
        'flex flex-col items-center justify-center rounded-xl border border-dashed border-white/10 bg-white/[0.015] px-6 py-12 text-center',
        className,
      )}
    >
      <Icon className="mb-3 size-6 text-[#8c8c8c]" />
      <p className="text-sm font-medium text-[#ffffff]">{title}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Notice({
  tone = 'amber',
  icon: Icon = TriangleAlert,
  children,
  className,
  action,
}: {
  tone?: 'amber' | 'rose' | 'emerald' | 'cyan' | 'zinc';
  icon?: LucideIcon;
  children: ReactNode;
  className?: string;
  action?: ReactNode;
}) {
  const tones = {
    amber: 'border-white/[0.1] bg-[#e0a542]/[0.08] text-[#f1cc83]',
    rose: 'border-white/[0.1] bg-[#e5484d]/[0.08] text-[#f5b0b2]',
    emerald: 'border-white/[0.1] bg-[#4cc38a]/[0.08] text-[#91e3bc]',
    cyan: 'border-white/[0.1] bg-[#2563eb]/[0.08] text-[#93c5fd]',
    zinc: 'border-white/[0.1] bg-[#1a1a1a] text-[#ffffff]',
  };
  const iconTones = {
    amber: 'text-[#e0a542]',
    rose: 'text-[#e5484d]',
    emerald: 'text-[#4cc38a]',
    cyan: 'text-[#60a5fa]',
    zinc: 'text-[#b3b3b3]',
  };
  return (
    <div className={classNames('flex flex-wrap items-start gap-3 rounded-xl border px-3.5 py-3 text-sm', tones[tone], className)}>
      <Icon className={classNames('mt-0.5 size-4 shrink-0', iconTones[tone])} />
      <div className="min-w-0 flex-1 leading-relaxed">{children}</div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={classNames('skeleton', className)} />;
}

/* ------------------------------------------------------------------ */
/* Form helpers                                                        */
/* ------------------------------------------------------------------ */

export function Field({
  label,
  hint,
  htmlFor,
  children,
  className,
}: {
  label: string;
  hint?: string;
  htmlFor?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={className}>
      <label className="label" htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      {hint && <p className="mt-1.5 text-[11px] leading-relaxed text-[#8c8c8c]">{hint}</p>}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled = false,
  label,
  size = 'md',
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label?: string;
  size?: 'sm' | 'md';
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={classNames(
        'relative inline-flex shrink-0 items-center rounded-full border transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] disabled:opacity-40',
        size === 'sm' ? 'h-4.5 w-8' : 'h-5 w-9',
        checked
          ? 'border-[#2563eb] bg-[#2563eb]'
          : 'border-white/[0.16] bg-[#000000]',
      )}
    >
      <span
        className={classNames(
          'inline-block rounded-full transition-transform duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
          checked ? 'bg-[#ffffff]' : 'bg-[#b3b3b3]',
          size === 'sm' ? 'size-3' : 'size-3.5',
          checked ? (size === 'sm' ? 'translate-x-[15px]' : 'translate-x-[17px]') : 'translate-x-[2.5px]',
        )}
      />
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Tabs                                                                */
/* ------------------------------------------------------------------ */

export interface TabItem<T extends string = string> {
  id: T;
  label: string;
  icon?: LucideIcon;
  count?: number;
}

export function Tabs<T extends string>({
  tabs,
  active,
  onChange,
  className,
}: {
  tabs: TabItem<T>[];
  active: T;
  onChange: (id: T) => void;
  className?: string;
}) {
  return (
    <div
      role="tablist"
      className={classNames(
        'no-scrollbar inline-flex max-w-full gap-1 overflow-x-auto border border-white/[0.09] bg-[#000000] p-1',
        className,
      )}
    >
      {tabs.map((tab) => {
        const Icon = tab.icon;
        const isActive = tab.id === active;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(tab.id)}
            className={classNames(
              'inline-flex shrink-0 items-center gap-2 border px-3 py-1 text-xs transition-[background-color,border-color,color] duration-120 ease-out',
              isActive
                ? 'border-white/[0.12] bg-[#1a1a1a] font-semibold text-[#ffffff]'
                : 'border-transparent font-medium text-[#8c8c8c] hover:bg-white/[0.04] hover:text-[#ffffff]',
            )}
          >
            {Icon && (
              <Icon
                className={classNames(
                  'size-4 shrink-0 transition-colors duration-120 ease-out',
                  isActive ? 'text-[#ffffff]' : 'text-[#8c8c8c]',
                )}
              />
            )}
            <span className="inline-grid">
              <span className="col-start-1 row-start-1" aria-hidden="true" style={{ fontWeight: 600, visibility: 'hidden' }}>
                {tab.label}
              </span>
              <span className="col-start-1 row-start-1">{tab.label}</span>
            </span>
            {tab.count !== undefined && (
              <span
                className={classNames(
                  'mono px-1.5 py-px text-[11px] leading-4 transition-colors duration-120 ease-out',
                  isActive ? 'bg-white/[0.09] text-[#ffffff]' : 'text-[#8c8c8c]',
                )}
              >
                {tab.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Modal & Drawer                                                      */
/* ------------------------------------------------------------------ */

const modalSizes = {
  sm: 'max-w-md',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
  '2xl': 'max-w-6xl',
};

export function Modal({
  open,
  onClose,
  title,
  icon: Icon,
  size = 'md',
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  icon?: LucideIcon;
  size?: keyof typeof modalSizes;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center overflow-y-auto p-0 sm:items-center sm:p-5">
      <div
        className="fixed inset-0 animate-fade-in bg-black/65"
        onClick={onClose}
        aria-hidden
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={classNames(
          'relative z-10 flex max-h-[92dvh] w-full animate-slide-up flex-col overflow-hidden rounded-t-xl border border-white/[0.12] bg-[#111111] shadow-[0_24px_64px_rgba(0,0,0,0.55)] [padding-bottom:env(safe-area-inset-bottom)] sm:rounded-xl',
          modalSizes[size],
        )}
      >
        <div className="flex items-center justify-between gap-4 border-b border-white/[0.08] px-5 py-4">
          <div className="flex min-w-0 items-center gap-2">
            {Icon && <Icon className="size-4 shrink-0 text-[#8c8c8c]" />}
            <h2 id={titleId} className="min-w-0 truncate text-sm font-semibold text-[#ffffff]">
              {title}
            </h2>
          </div>
          <IconButton label="Close" icon={X} onClick={onClose} />
        </div>
        <div className="scroll-pane min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-white/[0.08] bg-[#0a0a0a] px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  icon: Icon,
  headerExtra,
  children,
  width = 'max-w-2xl',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  icon?: LucideIcon;
  headerExtra?: ReactNode;
  children: ReactNode;
  width?: string;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className="absolute inset-0 animate-fade-in bg-black/60" onClick={onClose} aria-hidden />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={classNames(
          'relative z-10 flex h-full w-full animate-slide-in-right flex-col border-l border-white/[0.1] bg-[#111111] shadow-[0_0_64px_rgba(0,0,0,0.5)]',
          width,
        )}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-4">
          <div className="flex min-w-0 items-center gap-2">
            {Icon && <Icon className="size-4 shrink-0 text-[#8c8c8c]" />}
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold text-[#ffffff]">{title}</h2>
              {subtitle && <p className="truncate text-xs text-[#8c8c8c]" title={subtitle}>{subtitle}</p>}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {headerExtra}
            <IconButton label="Close" icon={X} onClick={onClose} />
          </div>
        </div>
        <div className="scroll-pane min-h-0 flex-1 overflow-y-auto">{children}</div>
      </aside>
    </div>,
    document.body,
  );
}

/* ------------------------------------------------------------------ */
/* Misc                                                                */
/* ------------------------------------------------------------------ */

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall back
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function CopyButton({
  text,
  label,
  size = 'sm',
  variant = 'ghost',
  className,
}: {
  text: string;
  label?: string;
  size?: ButtonSize;
  variant?: ButtonVariant;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const ok = await copyText(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <Button
      variant={variant}
      size={size}
      icon={copied ? Check : Copy}
      onClick={handleCopy}
      className={classNames(copied ? 'text-emerald-300' : '', className)}
      title={label ? `Copy ${label}` : 'Copy'}
    >
      {label ? (copied ? 'Copied' : label) : null}
    </Button>
  );
}

