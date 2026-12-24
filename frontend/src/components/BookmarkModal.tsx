import { useState, type FormEvent } from 'react';
import { Bookmark as BookmarkIcon } from 'lucide-react';
import { api, getErrorMessage } from '../lib/api';
import type { Bookmark, BookmarkPayload } from '../types';
import { Button, Field, Modal, Notice, Toggle } from './ui';
import { useToast } from './Toast';

const CATEGORY_SUGGESTIONS = ['Services', 'Media', 'Monitoring', 'Network', 'Tools', 'Other'];

export function normalizeBookmarkUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function BookmarkModal({
  open,
  onClose,
  bookmark,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  bookmark?: Bookmark | null;
  onSaved: () => void;
}) {
  const toast = useToast();
  const editing = Boolean(bookmark);
  const [name, setName] = useState(bookmark?.name ?? '');
  const [url, setUrl] = useState(bookmark?.url ?? '');
  const [category, setCategory] = useState(bookmark?.category ?? 'Services');
  const [icon, setIcon] = useState(bookmark?.icon ?? '');
  const [checkEnabled, setCheckEnabled] = useState(bookmark?.check_enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const cleanName = name.trim();
    const cleanUrl = normalizeBookmarkUrl(url);
    if (!cleanName) {
      setError('Give your bookmark a name');
      return;
    }
    try {
      const parsed = new URL(cleanUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        setError('URL must start with http:// or https://');
        return;
      }
    } catch {
      setError('Enter a valid URL');
      return;
    }
    const payload: BookmarkPayload = {
      name: cleanName,
      url: cleanUrl,
      category: category.trim() || 'Services',
      icon: icon.trim(),
      check_enabled: checkEnabled,
    };
    setSaving(true);
    try {
      if (editing && bookmark) {
        await api(`/api/bookmarks/${bookmark.id}`, { method: 'PUT', body: payload });
        toast.success('Bookmark updated', cleanName);
      } else {
        await api('/api/bookmarks', { method: 'POST', body: payload });
        toast.success('Bookmark added', cleanName);
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing ? 'Edit Bookmark' : 'Add Bookmark'}
      icon={BookmarkIcon}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="bookmark-form" loading={saving}>
            {editing ? 'Save Changes' : 'Add Bookmark'}
          </Button>
        </>
      }
    >
      <form id="bookmark-form" onSubmit={onSubmit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" htmlFor="bm-name">
            <input
              id="bm-name"
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Jellyfin"
              autoFocus
              disabled={saving}
            />
          </Field>
          <Field label="Category" htmlFor="bm-category">
            <input
              id="bm-category"
              className="input"
              list="bm-category-list"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="Services"
              disabled={saving}
            />
            <datalist id="bm-category-list">
              {CATEGORY_SUGGESTIONS.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          </Field>
        </div>

        <Field label="URL" htmlFor="bm-url">
          <input
            id="bm-url"
            className="input mono"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="http://192.168.1.10:8096"
            disabled={saving}
          />
        </Field>

        <Field label="Icon (optional)" htmlFor="bm-icon" hint="Image URL">
          <input
            id="bm-icon"
            className="input"
            value={icon}
            onChange={(e) => setIcon(e.target.value)}
            placeholder="https://…/icon.png"
            disabled={saving}
          />
        </Field>

        <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3">
          <p className="text-sm font-medium text-[#ffffff]">Health checks</p>
          <Toggle checked={checkEnabled} onChange={setCheckEnabled} label="Enable health checks" disabled={saving} />
        </div>

        {error && <Notice tone="rose">{error}</Notice>}
      </form>
    </Modal>
  );
}
