import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/**
 * Motty-inspired emerald-green tactile toggle switch with jelly thumb spring.
 */
export function JellySwitch({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => !disabled && onChange(!checked)}
      className={`jelly-switch relative inline-flex h-[22px] w-[40px] shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#7B87F5]/50 disabled:cursor-not-allowed disabled:opacity-45 ${
        checked
          ? 'border-[#7B87F5]/35 bg-[#5B6AF0] shadow-[inset_0_1px_2px_rgba(0,0,0,0.18)]'
          : 'border-[var(--issh-line)] bg-[var(--issh-surface-hot)]'
      }`}
    >
      <span
        className={`jelly-switch-thumb pointer-events-none block h-[16px] w-[16px] rounded-full bg-white shadow-sm ${
          checked ? 'translate-x-[20px]' : 'translate-x-[2px]'
        }`}
      />
    </button>
  );
}

/**
 * Segmented control with a spring-animated sliding pill indicator (jelly effect).
 */
export function JellySegmented<T extends string>({
  value,
  options,
  onChange,
  size = 'md',
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (next: T) => void;
  size?: 'sm' | 'md';
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  const measure = () => {
    const container = containerRef.current;
    const activeBtn = btnRefs.current[value];
    if (!container || !activeBtn) return;
    const cRect = container.getBoundingClientRect();
    const bRect = activeBtn.getBoundingClientRect();
    setPill({
      left: bRect.left - cRect.left,
      width: bRect.width,
      ready: true,
    });
  };

  useLayoutEffect(() => {
    measure();
  }, [value, options.length]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const obs = new ResizeObserver(() => measure());
    obs.observe(container);
    return () => obs.disconnect();
  }, [value]);

  const padCls = size === 'sm' ? 'px-2.5 py-1 text-[11px]' : 'px-3 py-1.5 text-xs';

  return (
    <div
      ref={containerRef}
      className="relative inline-flex max-w-full items-center overflow-x-auto rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-workspace)] p-0.5 select-none"
    >
      {pill.ready && pill.width > 0 && (
        <span
          aria-hidden="true"
          className="jelly-segmented-pill pointer-events-none absolute top-0.5 bottom-0.5 rounded-[calc(var(--issh-radius-ctrl)-2px)] bg-[#5B6AF0]/20 ring-1 ring-[#7B87F5]/30 shadow-[0_1px_4px_rgba(0,0,0,0.16)]"
          style={{
            transform: `translateX(${pill.left - 2}px)`,
            width: `${pill.width}px`,
          }}
        />
      )}
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              btnRefs.current[opt.value] = el;
            }}
            type="button"
            onClick={() => onChange(opt.value)}
            className={`relative z-10 cursor-pointer rounded-[calc(var(--issh-radius-ctrl)-2px)] font-medium transition-colors duration-150 ${padCls} ${
              active
                ? 'font-semibold text-[#7B87F5]'
                : 'text-[var(--issh-muted)] hover:text-[var(--issh-text)]'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * GlobalMeow-style grouped settings card with clean horizontal dividers and soft shadow.
 */
export function SettingCard({
  title,
  children,
}: {
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      {title && (
        <div className="px-1.5 text-xs font-semibold tracking-wide text-[var(--issh-muted)]">
          {title}
        </div>
      )}
      <div className="issh-card-surface divide-y divide-[var(--issh-line-subtle)] overflow-hidden rounded-[var(--issh-radius-card)]">
        {children}
      </div>
    </div>
  );
}

/**
 * Single row inside a SettingCard.
 */
export function SettingRow({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="min-w-0 flex-1">
        <div className="break-words text-[13px] font-medium text-[var(--issh-text)]">{title}</div>
        {description && (
          <div className="mt-0.5 break-words text-[11.5px] leading-relaxed text-[var(--issh-muted)]">
            {description}
          </div>
        )}
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-2 sm:shrink-0">{children}</div>
    </div>
  );
}

/**
 * Compact stepper control:  [ - ]  14 px  [ + ]
 */
export function JellyStepper({
  value,
  min,
  max,
  step = 1,
  unit = '',
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  onChange: (next: number) => void;
}) {
  const dec = () => onChange(Math.max(min, Number((value - step).toFixed(2))));
  const inc = () => onChange(Math.min(max, Number((value + step).toFixed(2))));

  return (
    <div className="inline-flex items-center gap-1.5">
      <button
        type="button"
        onClick={dec}
        disabled={value <= min}
        className="jelly-press flex h-7 w-7 items-center justify-center rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-workspace)] text-sm font-medium text-[var(--issh-text)] hover:bg-[var(--issh-surface-soft)] disabled:opacity-35"
      >
        −
      </button>
      <span className="min-w-[54px] text-center font-mono text-xs font-medium text-[var(--issh-text)]">
        {value}
        {unit ? ` ${unit}` : ''}
      </span>
      <button
        type="button"
        onClick={inc}
        disabled={value >= max}
        className="jelly-press flex h-7 w-7 items-center justify-center rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-workspace)] text-sm font-medium text-[var(--issh-text)] hover:bg-[var(--issh-surface-soft)] disabled:opacity-35"
      >
        +
      </button>
    </div>
  );
}
