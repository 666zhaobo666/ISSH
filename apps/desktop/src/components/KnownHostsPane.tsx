import { useCallback, useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { BookOpen, Check, Copy, RefreshCw, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { isTauriRuntime } from '../transport/runtime';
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
      setEntries([]);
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
    if (!isTauriRuntime() || selectedKeys.size === 0) return;
    const keys = Array.from(selectedKeys);
    for (const hostKey of keys) {
      await invoke('ssh_remove_known_host', { hostKey }).catch(() => {});
    }
    setEntries((prev) => prev.filter((item) => !selectedKeys.has(item.hostKey)));
    setSelectedKeys(new Set());
  };

  const handleDeleteOne = async (hostKey: string) => {
    if (!isTauriRuntime()) return;
    await invoke('ssh_remove_known_host', { hostKey }).catch(() => {});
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
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
          <BookOpen className="h-4 w-4" />
        </div>
        <div>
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
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="relative min-w-[200px] max-w-md flex-1">
          <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={isEn ? 'Search host, key type or fingerprint...' : '搜索主机、类型或指纹...'}
            className="w-full rounded-lg border border-white/10 bg-white/5 py-1.5 pl-9 pr-3 text-xs text-slate-200 outline-none focus:border-emerald-500/60"
          />
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadKnownHosts()}
            className="jelly-press flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-slate-200 hover:bg-white/10"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{isEn ? 'Refresh' : '刷新'}</span>
          </button>
          <button
            type="button"
            disabled={selectedKeys.size === 0}
            onClick={() => void handleDeleteSelected()}
            className="jelly-press flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/15 px-3 py-1.5 text-rose-300 hover:bg-rose-500/25 disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{isEn ? 'Delete' : '删除'}</span>
          </button>
        </div>
      </div>

      {/* Table / List */}
      <div className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-white/10 bg-[#0d121c]">
        {!isTauriRuntime() ? (
          <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-2 p-6 text-center text-slate-400">
            <ShieldCheck className="h-7 w-7 opacity-40" />
            <p>
              {isEn
                ? 'Known Hosts verification runs in the native Desktop / Android app.'
                : '主机密钥指纹库（known_hosts）在桌面客户端与安卓原生 App 中自动维护。'}
            </p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-2 p-6 text-center text-slate-400">
            <ShieldCheck className="h-7 w-7 opacity-40" />
            <p>{entries.length === 0 ? (isEn ? 'No trusted host keys yet' : '暂无已信任的主机指纹') : (isEn ? 'No matching records' : '没有匹配的记录')}</p>
          </div>
        ) : (
          <div className="divide-y divide-white/5">
            {/* Desktop Header Row */}
            <div className="hidden grid-cols-[36px_1.2fr_1fr_2fr_44px] items-center gap-2 bg-white/[0.03] px-3 py-2 text-[11px] font-medium text-slate-400 md:grid">
              <div className="flex justify-center">#</div>
              <div>{isEn ? 'Host' : '主机'}</div>
              <div>{isEn ? 'Key Type' : '密钥类型'}</div>
              <div>{isEn ? 'Fingerprint' : '指纹'}</div>
              <div />
            </div>

            {filtered.map((item) => {
              const checked = selectedKeys.has(item.hostKey);
              return (
                <div
                  key={item.hostKey}
                  className={`grid grid-cols-1 items-center gap-2 px-3 py-2.5 transition md:grid-cols-[36px_1.2fr_1fr_2fr_44px] ${
                    checked ? 'bg-emerald-500/10' : 'hover:bg-white/[0.03]'
                  }`}
                >
                  <div className="flex items-center gap-2 md:justify-center">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleSelect(item.hostKey)}
                      className="h-3.5 w-3.5 cursor-pointer accent-emerald-500"
                    />
                    <span className="font-mono font-medium text-slate-100 md:hidden">
                      {item.hostKey}
                    </span>
                  </div>

                  <div className="hidden truncate font-mono font-medium text-slate-100 md:block">
                    {item.hostKey}
                  </div>

                  <div className="truncate font-mono text-[11px] text-slate-400">
                    {item.keyType}
                  </div>

                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-mono text-[11px] text-slate-300" title={item.fingerprint}>
                      {item.fingerprint}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopy(item.fingerprint)}
                      className="shrink-0 rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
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
                      className="rounded p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400"
                      title={isEn ? 'Delete' : '删除'}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="mt-3 flex items-center justify-between border-t border-white/10 pt-2 text-[11px] text-slate-500">
        <span>
          {isEn
            ? `${filtered.length} record(s)`
            : `${filtered.length} 条记录`}
        </span>
        {selectedKeys.size > 0 && (
          <span className="text-emerald-400">
            {isEn ? `${selectedKeys.size} selected` : `已选择 ${selectedKeys.size} 条`}
          </span>
        )}
      </div>
    </div>
  );
}
