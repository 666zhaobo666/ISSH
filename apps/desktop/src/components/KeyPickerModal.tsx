import { useEffect, useMemo, useState } from 'react';
import { FileKey2, Lock, Search, X } from 'lucide-react';
import type { SshKey } from '@issh/core';
import { pushBackHandler } from '../utils/backStack';
import { isTouchDevice } from '../utils/touchEnv';

interface KeyPickerModalProps {
  keys: SshKey[];
  onSelect: (key: SshKey) => void;
  onClose: () => void;
}

/**
 * Searchable managed-key picker. Bottom-sheet on phones, centered dialog on
 * desktop/tablet — matches the app's dark theme. Filters by key 备注/名称 and
 * shows a hint of the public key fingerprint for disambiguation.
 */
export function KeyPickerModal({ keys, onSelect, onClose }: KeyPickerModalProps) {
  const [q, setQ] = useState('');

  useEffect(() => {
    return pushBackHandler(() => {
      onClose();
      return true;
    });
  }, [onClose]);

  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    if (!term) return keys;
    return keys.filter(
      (k) =>
        k.name.toLowerCase().includes(term) ||
        (k.publicKey ?? '').toLowerCase().includes(term)
    );
  }, [keys, q]);

  return (
    <div
      className="fixed inset-0 z-[90] flex items-end justify-center bg-black/60 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[80vh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-white/10 bg-[#101622] shadow-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-3">
          <h3 className="text-sm font-semibold text-slate-200">选择已有密钥</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-400 transition hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Search */}
        <div className="shrink-0 border-b border-white/5 px-4 py-2.5">
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              autoFocus={!isTouchDevice()}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="搜索密钥备注 / 名称…"
              className="w-full rounded-lg border border-white/10 bg-white/5 py-2 pl-8 pr-3 text-sm text-slate-200 outline-none transition focus:border-sky-500"
            />
          </div>
        </div>

        {/* List */}
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-10 text-center">
              <FileKey2 className="h-8 w-8 text-slate-600" />
              <p className="text-xs text-slate-500">
                {keys.length === 0 ? '还没有受管密钥' : '没有匹配的密钥'}
              </p>
              <p className="text-[11px] text-slate-600">
                可在「设置 → SSH 密钥管理」中生成或导入
              </p>
            </div>
          ) : (
            filtered.map((k) => (
              <button
                key={k.id}
                type="button"
                onClick={() => onSelect(k)}
                className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition hover:bg-white/5"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400">
                  <FileKey2 className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-slate-200">{k.name}</span>
                  {k.publicKey && (
                    <span className="block truncate font-mono text-[11px] text-slate-500">
                      {k.publicKey.split(' ')[0]}
                    </span>
                  )}
                </span>
                {k.passphrase ? (
                  <span
                    className="shrink-0 text-slate-500"
                    title="该密钥带密码"
                  >
                    <Lock className="h-3.5 w-3.5" />
                  </span>
                ) : null}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
