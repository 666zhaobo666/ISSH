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
        className={`jelly-press flex items-center justify-between gap-1.5 rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] px-2.5 py-1.5 text-xs text-[var(--issh-text)] transition hover:bg-[var(--issh-surface-soft)] ${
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
          className={`h-3.5 w-3.5 shrink-0 text-[var(--issh-muted)] transition-transform duration-200 ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            style={{ top: pos.top, left: pos.left, minWidth: pos.minWidth }}
            className="jelly-modal-enter fixed z-[9999] max-h-64 overflow-y-auto rounded-[var(--issh-radius-card)] border border-[var(--issh-line)] bg-[var(--issh-surface)] p-1 shadow-2xl"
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
                  className={`jelly-press flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition ${
                    mono ? 'font-mono' : ''
                  } ${
                    active
                      ? 'bg-[var(--issh-surface-hot)] font-medium text-[var(--issh-text)]'
                      : 'text-[var(--issh-text)] hover:bg-[var(--issh-surface-soft)]'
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
                  {active && <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}
