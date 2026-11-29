import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { pushBackHandler } from '../utils/backStack';

export interface CustomSelectOption {
  value: string;
  label: string;
  dotColor?: string;
}

interface CustomSelectProps {
  value: string;
  options: CustomSelectOption[];
  onChange: (value: string) => void;
  icon?: ReactNode;
  title?: string;
  mono?: boolean;
  align?: 'left' | 'right';
  className?: string;
}

/**
 * Theme-matched custom dropdown select rendered via Portal so it is never
 * clipped by overflow-hidden sidebars/cards. Replaces ugly native <select>.
 */
export function CustomSelect({
  value,
  options,
  onChange,
  icon,
  title,
  mono = false,
  align = 'right',
  className = '',
}: CustomSelectProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; minWidth: number }>({
    top: 0,
    left: 0,
    minWidth: 140,
  });
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selected = options.find((o) => o.value === value) ?? options[0];

  const updatePos = () => {
    const rect = btnRef.current?.getBoundingClientRect();
    if (!rect) return;
    const minWidth = Math.max(rect.width, 148);
    const left =
      align === 'right'
        ? Math.max(8, Math.min(window.innerWidth - minWidth - 8, rect.right - minWidth))
        : Math.max(8, Math.min(window.innerWidth - minWidth - 8, rect.left));
    const top = Math.min(window.innerHeight - 220, rect.bottom + 6);
    setPos({ top, left, minWidth });
  };

  useEffect(() => {
    if (!open) return;
    updatePos();
    const removeBack = pushBackHandler(() => {
      setOpen(false);
      return true;
    });
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', updatePos);
    return () => {
      removeBack();
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', updatePos);
    };
  }, [open, align]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        title={title}
        onClick={() => setOpen((v) => !v)}
        className={`flex items-center justify-between gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-xs text-slate-200 transition hover:border-white/20 hover:bg-white/10 ${
          mono ? 'font-mono' : ''
        } ${className}`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {icon}
          {selected?.dotColor && (
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-full border border-white/25"
              style={{ backgroundColor: selected.dotColor }}
            />
          )}
          <span className="truncate">{selected?.label ?? value}</span>
        </span>
        <ChevronDown
          className={`h-3 w-3 shrink-0 text-slate-400 transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            style={{ top: pos.top, left: pos.left, minWidth: pos.minWidth }}
            className="fixed z-[95] max-h-60 overflow-y-auto rounded-xl border border-white/15 bg-[#101622] p-1 shadow-2xl backdrop-blur-md"
          >
            {options.map((opt) => {
              const active = opt.value === value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                    mono ? 'font-mono' : ''
                  } ${
                    active
                      ? 'bg-sky-500/20 font-medium text-sky-300'
                      : 'text-slate-200 hover:bg-white/10'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {opt.dotColor && (
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full border border-white/25"
                        style={{ backgroundColor: opt.dotColor }}
                      />
                    )}
                    <span className="truncate">{opt.label}</span>
                  </span>
                  {active && <Check className="h-3.5 w-3.5 shrink-0 text-sky-400" />}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}
