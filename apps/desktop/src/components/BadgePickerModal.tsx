import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Check, Search, X } from 'lucide-react';
import { pushBackHandler } from '../utils/backStack';
import { isTouchDevice } from '../utils/touchEnv';

export interface BadgePickerOption {
  value: string;
  label: string;
  keywords: string;
  icon: ReactNode;
}

interface BadgePickerModalProps {
  title: string;
  placeholder: string;
  options: BadgePickerOption[];
  selectedValue: string;
  onSelect: (value: string) => void;
  onClose: () => void;
}

/**
 * Theme-matched fuzzy-searchable picker modal (bottom sheet on phones,
 * centered dialog on desktop/tablet) — matches KeyPickerModal visual language.
 */
export function BadgePickerModal({
  title,
  placeholder,
  options,
  selectedValue,
  onSelect,
  onClose,
}: BadgePickerModalProps) {
  const [query, setQuery] = useState('');

  useEffect(() => {
    return pushBackHandler(() => {
      onClose();
      return true;
    });
  }, [onClose]);

  const filtered = useMemo(() => {
    const terms = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (terms.length === 0) return options;
    return options.filter((opt) => {
      const hay = `${opt.value} ${opt.label} ${opt.keywords}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }, [options, query]);

  return (
    <div
      className="fixed inset-0 z-[90] flex items-end justify-center bg-black/60 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[78vh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-white/10 bg-[#101622] pb-[env(safe-area-inset-bottom)] shadow-2xl sm:rounded-2xl sm:pb-0"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-3">
          <h3 className="text-sm font-semibold text-slate-200">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-400 transition hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="shrink-0 border-b border-white/5 px-4 py-2.5">
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              autoFocus={!isTouchDevice()}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={placeholder}
              className="w-full rounded-lg border border-white/10 bg-white/5 py-2 pl-8 pr-3 text-sm text-slate-200 outline-none transition focus:border-sky-500"
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-500">
              没有匹配的选项
            </div>
          ) : (
            <div className="space-y-0.5">
              {filtered.map((opt) => {
                const active = opt.value === selectedValue;
                return (
                  <button
                    key={opt.value || '__auto__'}
                    type="button"
                    onClick={() => {
                      onSelect(opt.value);
                      onClose();
                    }}
                    className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition ${
                      active
                        ? 'bg-sky-500/15 text-sky-300'
                        : 'text-slate-200 hover:bg-white/5'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="shrink-0">{opt.icon}</span>
                      <span className="truncate text-xs font-medium">{opt.label}</span>
                    </div>
                    {active && <Check className="h-4 w-4 shrink-0 text-sky-400" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
