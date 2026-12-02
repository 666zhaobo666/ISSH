import { useCallback, useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { BookOpen, Check, Copy, RefreshCw, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { isTauriRuntime } from '../transport/runtime';
import {
  listWebKnownHosts,
  removeWebKnownHost,
  WEB_KNOWN_HOSTS_UPDATED_EVENT,
} from '../utils/webKnownHosts';
import { useI18n } from '../i18n';

interface KnownHostEntry {
  hostKey: string;
  keyType: string;
  fingerprint: string;
  trustedAt: number;
}

export function KnownHostsPane() {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [entries, setEntries] = useState<KnownHostEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadKnownHosts = useCallback(async () => {
    if (!isTauriRuntime()) {
      setEntries(listWebKnownHosts());
      setSelectedKeys(new Set());
      return;
    }
    setLoading(true);
    try {
      const list = await invoke<KnownHostEntry[]>('ssh_list_known_hosts');
      setEntries(list);
      setSelectedKeys(new Set());
    } catch {
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadKnownHosts();
    if (isTauriRuntime()) return;
    const onUpdated = () => {
      setEntries(listWebKnownHosts());
    };
    window.addEventListener(WEB_KNOWN_HOSTS_UPDATED_EVENT, onUpdated);
    return () => {
      window.removeEventListener(WEB_KNOWN_HOSTS_UPDATED_EVENT, onUpdated);
    };
  }, [loadKnownHosts]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        e.hostKey.toLowerCase().includes(q) ||
        e.keyType.toLowerCase().includes(q) ||
        e.fingerprint.toLowerCase().includes(q)
    );
  }, [entries, query]);

  const toggleSelect = (hostKey: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(hostKey)) next.delete(hostKey);
      else next.add(hostKey);
      return next;
    });
  };

  const handleDeleteSelected = async () => {
    if (selectedKeys.size === 0) return;
    const keys = Array.from(selectedKeys);
    if (isTauriRuntime()) {
      for (const hostKey of keys) {
        await invoke('ssh_remove_known_host', { hostKey }).catch(() => {});
      }
    } else {
      for (const hostKey of keys) {
        removeWebKnownHost(hostKey);
      }
    }
    setEntries((prev) => prev.filter((item) => !selectedKeys.has(item.hostKey)));
    setSelectedKeys(new Set());
  };

  const handleDeleteOne = async (hostKey: string) => {
    if (isTauriRuntime()) {
      await invoke('ssh_remove_known_host', { hostKey }).catch(() => {});
    } else {
      removeWebKnownHost(hostKey);
    }
    setEntries((prev) => prev.filter((item) => item.hostKey !== hostKey));
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      next.delete(hostKey);
      return next;
    });
  };

  const handleCopy = (fp: string) => {
    void navigator.clipboard.writeText(fp);
    setCopiedKey(fp);
    window.setTimeout(() => setCopiedKey(null), 1500);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--issh-workspace)] p-4 sm:p-6 text-xs text-[var(--issh-text)]">
      {/* Header */}
      <div className="mb-4 flex items-center gap-2.5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
          <BookOpen className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <h1 className="text-base font-semibold text-[var(--issh-text)]">
            {isEn ? 'Known Hosts' : '已知主机'}
          </h1>
          <p className="text-[11.5px] text-[var(--issh-muted)]">
            {isEn
              ? 'View host keys trusted by this app. Select records to delete or re-verify.'
              : '查看此应用信任的主机密钥。可选择一条或多条记录进行删除或重新验证。'}
          </p>
        </div>
      </div>

      {/* Toolbar */}
      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-md sm:flex-1">
          <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--issh-faint)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={isEn ? 'Search host, key type or fingerprint...' : '搜索主机、类型或指纹...'}
            className="w-full rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface)] py-2 pl-9 pr-3 text-xs text-[var(--issh-text)] outline-none placeholder:text-[var(--issh-faint)] focus:border-emerald-500/60"
          />
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => void loadKnownHosts()}
            className="jelly-press flex items-center gap-1.5 rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface)] px-3 py-1.5 font-medium text-[var(--issh-text)] hover:bg-[var(--issh-surface-soft)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{isEn ? 'Refresh' : '刷新'}</span>
          </button>
          <button
            type="button"
            disabled={selectedKeys.size === 0}
            onClick={() => void handleDeleteSelected()}
            className="jelly-press flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/15 px-3 py-1.5 font-medium text-rose-400 hover:bg-rose-500/25 disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{isEn ? 'Delete' : '删除'}</span>
          </button>
        </div>
      </div>

      {/* Table (Desktop) / Clean Cards (Mobile) */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {filtered.length === 0 ? (
          <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--issh-line)] bg-[var(--issh-surface)] p-6 text-center text-[var(--issh-muted)]">
            <ShieldCheck className="h-7 w-7 opacity-45" />
            <p>
              {entries.length === 0
                ? isEn
                  ? 'No trusted host keys yet'
                  : '暂无已信任的主机指纹'
                : isEn
                  ? 'No matching records'
                  : '没有匹配的记录'}
            </p>
          </div>
        ) : (
          <>
            {/* Mobile Clean Card List */}
            <div className="space-y-2 md:hidden">
              {filtered.map((item) => {
                const checked = selectedKeys.has(item.hostKey);
                return (
                  <div
                    key={item.hostKey}
                    className={`rounded-xl border p-3 transition ${
                      checked
                        ? 'border-emerald-500/50 bg-emerald-500/10'
                        : 'border-[var(--issh-line)] bg-[var(--issh-surface)]'
                    }`}
                  >
                    {/* Top Row: Checkbox + Host + Key Type Pill + Delete */}
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleSelect(item.hostKey)}
                        className="h-4 w-4 shrink-0 cursor-pointer accent-emerald-500"
                      />
                      <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-[var(--issh-text)]">
                        {item.hostKey}
                      </span>
                      <span className="shrink-0 rounded-md bg-[var(--issh-surface-soft)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--issh-muted)]">
                        {item.keyType}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleDeleteOne(item.hostKey)}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--issh-muted)] active:bg-rose-500/15 active:text-rose-400"
                        title={isEn ? 'Delete' : '删除'}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {/* Bottom Row: Fingerprint Pill + Copy */}
                    <div className="mt-2 flex items-center gap-2 pl-6">
                      <div
                        className="min-w-0 flex-1 truncate rounded-lg bg-[var(--issh-surface-soft)] px-2.5 py-1.5 font-mono text-[10.5px] text-[var(--issh-muted)]"
                        title={item.fingerprint}
                      >
                        {item.fingerprint}
                      </div>
                      <button
                        type="button"
                        onClick={() => handleCopy(item.fingerprint)}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] text-[var(--issh-muted)] active:bg-emerald-500/15"
                        title={isEn ? 'Copy fingerprint' : '复制指纹'}
                      >
                        {copiedKey === item.fingerprint ? (
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Desktop Structured Table */}
            <div className="hidden overflow-hidden rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface)] md:block">
              <div className="grid grid-cols-[36px_1.2fr_1fr_2fr_44px] items-center gap-2 border-b border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-3 py-2 text-[11px] font-medium text-[var(--issh-muted)]">
                <div className="flex justify-center">#</div>
                <div>{isEn ? 'Host' : '主机'}</div>
                <div>{isEn ? 'Key Type' : '密钥类型'}</div>
                <div>{isEn ? 'Fingerprint' : '指纹'}</div>
                <div />
              </div>

              <div className="divide-y divide-[var(--issh-line-subtle)]">
                {filtered.map((item) => {
                  const checked = selectedKeys.has(item.hostKey);
                  return (
                    <div
                      key={item.hostKey}
                      className={`grid grid-cols-[36px_1.2fr_1fr_2fr_44px] items-center gap-2 px-3 py-2.5 transition ${
                        checked ? 'bg-emerald-500/10' : 'hover:bg-[var(--issh-surface-soft)]'
                      }`}
                    >
                      <div className="flex justify-center">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSelect(item.hostKey)}
                          className="h-3.5 w-3.5 cursor-pointer accent-emerald-500"
                        />
                      </div>

                      <div className="truncate font-mono font-medium text-[var(--issh-text)]">
                        {item.hostKey}
                      </div>

                      <div className="truncate font-mono text-[11px] text-[var(--issh-muted)]">
                        {item.keyType}
                      </div>

                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className="truncate font-mono text-[11px] text-[var(--issh-muted)]"
                          title={item.fingerprint}
                        >
                          {item.fingerprint}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleCopy(item.fingerprint)}
                          className="shrink-0 rounded p-1 text-[var(--issh-muted)] hover:bg-[var(--issh-surface-hot)] hover:text-[var(--issh-text)]"
                          title={isEn ? 'Copy fingerprint' : '复制指纹'}
                        >
                          {copiedKey === item.fingerprint ? (
                            <Check className="h-3 w-3 text-emerald-400" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                        </button>
                      </div>

                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => void handleDeleteOne(item.hostKey)}
                          className="rounded p-1.5 text-[var(--issh-muted)] hover:bg-rose-500/15 hover:text-rose-400"
                          title={isEn ? 'Delete' : '删除'}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </div>

      {/* Footer */}
      <div className="mt-3 flex items-center justify-between border-t border-[var(--issh-line)] pt-2 text-[11px] text-[var(--issh-muted)]">
        <span>
          {isEn ? `${filtered.length} record(s)` : `${filtered.length} 条记录`}
        </span>
        {selectedKeys.size > 0 && (
          <span className="font-medium text-emerald-400">
            {isEn ? `${selectedKeys.size} selected` : `已选择 ${selectedKeys.size} 条`}
          </span>
        )}
      </div>
    </div>
  );
}
