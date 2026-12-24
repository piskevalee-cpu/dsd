import { useEffect, useState } from 'react';
import { Bell, BellOff, BellRing } from 'lucide-react';
import {
  notificationsEnabled,
  notifyPermission,
  notifySupport,
  requestNotificationAccess,
  sendSystemNotification,
  setNotificationsEnabled,
  subscribeNotifications,
} from '../lib/notifications';
import { useToast } from './Toast';
import { Button, Notice } from './ui';
import { classNames } from '../lib/format';

function useNotificationState() {
  const [, force] = useState(0);
  useEffect(() => subscribeNotifications(() => force((n) => n + 1)), []);
  return {
    support: notifySupport(),
    permission: notifyPermission(),
    enabled: notificationsEnabled(),
  };
}

/** Header bell (or mobile bottom-bar item): asks for access, or toggles delivery once granted. */
export function NotificationBell({ variant = 'header' }: { variant?: 'header' | 'bar' }) {
  const toast = useToast();
  const { support, permission, enabled } = useNotificationState();
  if (support === 'unsupported') return null;

  const onClick = async () => {
    if (support === 'insecure') {
      toast.warning(
        'Notifications need HTTPS',
        'Browsers only allow notifications on https:// or localhost. Open DSD through Tailscale Serve (HTTPS).',
      );
      return;
    }
    if (permission === 'denied') {
      toast.warning('Notifications are blocked', 'Allow notifications for this site in your browser settings.');
      return;
    }
    if (permission !== 'granted') {
      const res = await requestNotificationAccess();
      if (res === 'granted') {
        sendSystemNotification('DSD notifications enabled', 'You will be notified of alerts and errors.', { force: true });
      } else {
        toast.info('Notifications not enabled');
      }
      return;
    }
    setNotificationsEnabled(!enabled);
    toast.info(enabled ? 'Notifications muted' : 'Notifications on');
  };

  const Icon = permission === 'granted' ? (enabled ? BellRing : BellOff) : Bell;
  const label =
    permission === 'granted' ? (enabled ? 'Mute system notifications' : 'Unmute system notifications') : 'Enable system notifications';
  if (variant === 'bar') {
    return (
      <button
        type="button"
        onClick={() => void onClick()}
        title={label}
        aria-label={label}
        className={classNames(
          'flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 px-0.5 text-[10px] leading-tight font-medium active:bg-white/[0.06] active:text-[#ffffff] max-[375px]:text-[9px]',
          permission === 'granted' && enabled ? 'text-[#4cc38a]' : 'text-[#8c8c8c]',
        )}
      >
        <Icon className="size-5 shrink-0" />
        <span className="max-w-full truncate">Notifications</span>
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={() => void onClick()}
      title={label}
      aria-label={label}
      className={classNames(
        'ml-auto flex items-center gap-1.5 rounded-md p-1.5 text-xs transition-colors duration-150 hover:bg-white/[0.06]',
        permission === 'granted' && enabled ? 'text-[#4cc38a]' : 'text-[#b3b3b3] hover:text-[#ffffff]',
      )}
    >
      <Icon className="size-4" />
      {permission === 'default' && <span className="hidden sm:inline">Enable notifications</span>}
    </button>
  );
}

/** Settings card body. */
export function NotificationSettings() {
  const toast = useToast();
  const { support, permission, enabled } = useNotificationState();

  if (support !== 'ok') {
    return (
      <Notice tone="amber">
        {support === 'insecure'
          ? 'Browser notifications require a secure context. Open DSD over https:// (e.g. Tailscale Serve) or via localhost.'
          : 'This browser does not support notifications.'}
      </Notice>
    );
  }
  if (permission === 'denied') {
    return <Notice tone="amber">Notifications are blocked for this site. Re-allow them in your browser's site settings.</Notice>;
  }
  if (permission !== 'granted') {
    return (
      <Button
        variant="primary"
        size="sm"
        icon={Bell}
        onClick={() => void requestNotificationAccess().then((r) => r === 'granted' && toast.success('Notifications enabled'))}
      >
        Enable notifications
      </Button>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="secondary" icon={enabled ? BellOff : BellRing} onClick={() => setNotificationsEnabled(!enabled)}>
        {enabled ? 'Mute' : 'Unmute'}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => sendSystemNotification('DSD test notification', 'System notifications are working.', { force: true })}
        disabled={!enabled}
      >
        Send test
      </Button>
      <span className="text-xs text-[#8c8c8c]">{enabled ? 'Enabled' : 'Muted'}</span>
    </div>
  );
}
