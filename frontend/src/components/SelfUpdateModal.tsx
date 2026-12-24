import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, ExternalLink, RefreshCw } from 'lucide-react';
import { api, errStatus, getErrorMessage } from '../lib/api';
import type { Health, SelfUpdateApplyResponse, SelfUpdateStatus } from '../types';
import { Badge, Button, Modal, Notice, Spinner, buttonClasses } from './ui';

function normalizeVersion(version: string | null | undefined): string {
  return (version ?? '').trim().replace(/^v/i, '');
}

export function formatVersion(version: string | null | undefined): string {
  const clean = normalizeVersion(version);
  return clean ? `v${clean}` : '—';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** Poll /api/health until the restarted server reports a different version, then reload. */
export async function waitForSelfUpdateRestart(
  currentVersion: string,
  _targetVersion?: string | null,
): Promise<void> {
  const previous = normalizeVersion(currentVersion);
  // eslint-disable-next-line no-constant-condition
  for (;;) {
    await sleep(1500);
    try {
      const health = await api<Health>('/api/health');
      if (normalizeVersion(health.version) !== previous) {
        window.location.reload();
        return;
      }
    } catch {
      // Server is restarting — keep polling.
    }
  }
}

/**
 * POST /api/self-update/apply, then wait for the new version and reload the page.
 * Resolves only if reload happens; rejects when the apply request itself fails.
 */
export async function applySelfUpdate(
  currentVersion: string,
  targetVersion?: string | null,
): Promise<void> {
  try {
    await api<SelfUpdateApplyResponse>('/api/self-update/apply', { method: 'POST' });
  } catch (err) {
    // A dropped connection (status 0) usually means the server is already restarting.
    if (errStatus(err) !== 0) throw err;
  }
  await waitForSelfUpdateRestart(currentVersion, targetVersion);
}

export function SelfUpdateModal({ isAdmin }: { isAdmin: boolean }) {
  const [status, setStatus] = useState<SelfUpdateStatus | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [skipping, setSkipping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollStartedRef = useRef(false);

  const loadStatus = useCallback(async () => {
    try {
      const res = await api<SelfUpdateStatus>('/api/self-update/status');
      setStatus(res);
      return res;
    } catch {
      // The popup must never block the UI if the check endpoint is unavailable.
      return null;
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    const id = window.setInterval(() => {
      void loadStatus();
    }, 15 * 60 * 1000);
    return () => window.clearInterval(id);
  }, [loadStatus]);

  const latestVersion = status?.latest_version ?? null;
  const updateAvailable = Boolean(
    status?.update_available &&
      latestVersion &&
      latestVersion !== status?.skipped_version &&
      latestVersion !== dismissedVersion,
  );
  const backendUpdating = Boolean(status?.updating);
  const showProgress = applying || backendUpdating;
  const show = showProgress || updateAvailable;

  // If the backend reports an update already in progress (e.g. auto-update),
  // follow it through the restart and reload on the new version.
  useEffect(() => {
    if (!backendUpdating || pollStartedRef.current || !status) return;
    pollStartedRef.current = true;
    void waitForSelfUpdateRestart(status.current_version, status.latest_version).catch(() => {
      pollStartedRef.current = false;
    });
  }, [backendUpdating, status]);

  const dismiss = useCallback(() => {
    if (applying || backendUpdating) return;
    setDismissedVersion(latestVersion ?? '__none__');
  }, [applying, backendUpdating, latestVersion]);

  const handleSkip = async () => {
    if (!latestVersion) return;
    setSkipping(true);
    setError(null);
    try {
      const res = await api<SelfUpdateStatus>('/api/self-update/skip', {
        method: 'POST',
        body: { version: latestVersion },
      });
      setStatus(res);
      setDismissedVersion(latestVersion);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setSkipping(false);
    }
  };

  const handleUpdateNow = async () => {
    if (!status || applying) return;
    pollStartedRef.current = true;
    setApplying(true);
    setError(null);
    try {
      await applySelfUpdate(status.current_version, status.latest_version);
    } catch (err) {
      pollStartedRef.current = false;
      setApplying(false);
      setError(getErrorMessage(err));
    }
  };

  if (!show || !status) return null;

  const busy = applying || skipping || backendUpdating;

  return (
    <Modal
      open
      onClose={dismiss}
      icon={RefreshCw}
      title="Update Available for DSD"
      footer={
        showProgress ? undefined : (
          <>
            {isAdmin && (
              <Button variant="secondary" onClick={() => void handleSkip()} loading={skipping} disabled={busy}>
                Skip
              </Button>
            )}
            {status.release_url && (
              <a
                href={status.release_url}
                target="_blank"
                rel="noopener noreferrer"
                className={buttonClasses('secondary', 'md')}
              >
                <ExternalLink className="size-4" />
                View GitHub Release
              </a>
            )}
            {isAdmin && (
              <Button variant="primary" icon={Download} onClick={() => void handleUpdateNow()} disabled={busy}>
                Update Now
              </Button>
            )}
          </>
        )
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="brand" className="mono">
            {formatVersion(status.current_version)} → {formatVersion(status.latest_version)}
          </Badge>
        </div>

        {showProgress ? (
          <div className="flex items-start gap-3 rounded-xl border border-white/[0.08] bg-white/[0.02] px-4 py-3.5">
            <Spinner className="mt-0.5 size-4 shrink-0 text-[#d4d4d4]" />
            <div>
              <p className="text-sm font-medium text-[#ffffff]">Downloading &amp; restarting DSD…</p>
            </div>
          </div>
        ) : (
          <>
            <div>
              <p className="mb-1.5 text-xs font-medium text-[#8c8c8c]">
                Release notes
              </p>
              <div className="code-panel max-h-56 overflow-y-auto whitespace-pre-wrap break-words p-3">
                {status.release_notes?.trim() ? status.release_notes : 'No release notes were provided for this version.'}
              </div>
            </div>

            {!isAdmin && <p className="text-xs text-[#8c8c8c]">Only an administrator can apply this update</p>}
          </>
        )}

        {status.error && !showProgress && (
          <p className="text-xs leading-relaxed text-rose-300/90">{status.error}</p>
        )}
        {error && <Notice tone="rose">{error}</Notice>}
      </div>
    </Modal>
  );
}
