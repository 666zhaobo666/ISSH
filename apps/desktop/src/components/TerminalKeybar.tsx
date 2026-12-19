import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Lock,
  TerminalSquare,
} from 'lucide-react';
import { useI18n } from '../i18n';

export type ModifierMode = 'off' | 'sticky' | 'locked';

export interface TerminalModifierState {
  ctrl: ModifierMode;
  alt: ModifierMode;
  ctrlHeld: boolean;
  altHeld: boolean;
}

export interface ModifierUsedRef {
  ctrl: boolean;
  alt: boolean;
}

/**
 * Applies active Ctrl / Alt modifiers (sticky, locked, or physically held) to terminal input data.
 * Works identically for characters typed on the mobile virtual keyboard and keybar sequences.
 */
export function applyTerminalModifiers(
  data: string,
  state: TerminalModifierState
): { output: string; consumeCtrl: boolean; consumeAlt: boolean } {
  const ctrlActive = state.ctrl !== 'off' || state.ctrlHeld;
  const altActive = state.alt !== 'off' || state.altHeld;
  if (!ctrlActive && !altActive) {
    return { output: data, consumeCtrl: false, consumeAlt: false };
  }

  let out = data;
  let consumedCtrl = false;
  let consumedAlt = false;

  // Arrow keys with modifiers: \x1b[A..D -> \x1b[1;{mod}A..D
  const arrowMatch = /^\x1b\[([ABCDHF])$/.exec(out);
  if (arrowMatch) {
    const mod = 1 + (altActive ? 2 : 0) + (ctrlActive ? 4 : 0);
    out = `\x1b[1;${mod}${arrowMatch[1]}`;
    return { output: out, consumeCtrl: ctrlActive, consumeAlt: altActive };
  }

  if (ctrlActive && out.length === 1) {
    const ch = out;
    const upper = ch.toUpperCase().charCodeAt(0);
    if (upper >= 65 && upper <= 90) {
      // A-Z -> 0x01..0x1A (Ctrl+C = \x03, Ctrl+D = \x04, Ctrl+Z = \x1A, etc.)
      out = String.fromCharCode(upper - 64);
      consumedCtrl = true;
    } else if (ch === ' ' || ch === '@' || ch === '2') {
      out = '\x00';
      consumedCtrl = true;
    } else if (ch === '[' || ch === '3') {
      out = '\x1b';
      consumedCtrl = true;
    } else if (ch === '\\' || ch === '4') {
      out = '\x1c';
      consumedCtrl = true;
    } else if (ch === ']' || ch === '5') {
      out = '\x1d';
      consumedCtrl = true;
    } else if (ch === '^' || ch === '6') {
      out = '\x1e';
      consumedCtrl = true;
    } else if (ch === '_' || ch === '-' || ch === '7' || ch === '/') {
      out = '\x1f';
      consumedCtrl = true;
    } else if (ch === '?' || ch === '8') {
      out = '\x7f';
      consumedCtrl = true;
    }
  }

  if (altActive && out.length > 0) {
    if (!out.startsWith('\x1b')) {
      out = `\x1b${out}`;
    }
    consumedAlt = true;
  }

  return {
    output: out,
    consumeCtrl: consumedCtrl || ctrlActive,
    consumeAlt: consumedAlt || altActive,
  };
}

interface TerminalKeybarProps {
  disabled?: boolean;
  ctrlMode?: ModifierMode;
  altMode?: ModifierMode;
  ctrlHeld?: boolean;
  altHeld?: boolean;
  modifierUsedRef?: { current: ModifierUsedRef };
  onChangeCtrlMode?: (mode: ModifierMode) => void;
  onChangeAltMode?: (mode: ModifierMode) => void;
  onChangeCtrlHeld?: (held: boolean) => void;
  onChangeAltHeld?: (held: boolean) => void;
  onSendSequence: (seq: string) => void;
  onOpenCommands?: () => void;
}

const REPEAT_DELAY_MS = 350;
const REPEAT_INTERVAL_MS = 65;
const MOD_LONG_PRESS_MS = 450;
const MOD_DOUBLE_TAP_MS = 320;

/**
 * Termius / Termux-style mobile virtual shortcut keybar for SSH terminal:
 * - CTRL / ALT support:
 *   1. Single tap -> sticky for next key typed on virtual keyboard or keybar
 *   2. Hold while typing (multi-touch) -> acts like physical Ctrl/Alt key
 *   3. Long-press (450ms) or double-tap -> locks modifier until tapped again
 * - ESC / TAB / Arrows / Symbols support long-press continuous repeat
 * - Prevents focus theft so virtual keyboard never dismisses when tapping keys
 */
export function TerminalKeybar({
  disabled = false,
  ctrlMode: controlledCtrl,
  altMode: controlledAlt,
  ctrlHeld: controlledCtrlHeld,
  altHeld: controlledAltHeld,
  modifierUsedRef,
  onChangeCtrlMode,
  onChangeAltMode,
  onChangeCtrlHeld,
  onChangeAltHeld,
  onSendSequence,
  onOpenCommands,
}: TerminalKeybarProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [innerCtrl, setInnerCtrl] = useState<ModifierMode>('off');
  const [innerAlt, setInnerAlt] = useState<ModifierMode>('off');
  const [innerCtrlHeld, setInnerCtrlHeld] = useState(false);
  const [innerAltHeld, setInnerAltHeld] = useState(false);
  const fallbackUsedRef = useRef<ModifierUsedRef>({ ctrl: false, alt: false });
  const usedRef = modifierUsedRef ?? fallbackUsedRef;

  const ctrlMode = controlledCtrl ?? innerCtrl;
  const altMode = controlledAlt ?? innerAlt;
  const ctrlHeld = controlledCtrlHeld ?? innerCtrlHeld;
  const altHeld = controlledAltHeld ?? innerAltHeld;

  const setCtrlMode = onChangeCtrlMode ?? setInnerCtrl;
  const setAltMode = onChangeAltMode ?? setInnerAlt;
  const setCtrlHeld = onChangeCtrlHeld ?? setInnerCtrlHeld;
  const setAltHeld = onChangeAltHeld ?? setInnerAltHeld;

  const stateRef = useRef<TerminalModifierState>({
    ctrl: ctrlMode,
    alt: altMode,
    ctrlHeld,
    altHeld,
  });
  stateRef.current = { ctrl: ctrlMode, alt: altMode, ctrlHeld, altHeld };

  const repeatDelayRef = useRef<number | null>(null);
  const repeatIntervalRef = useRef<number | null>(null);
  const modLongPressRef = useRef<{ ctrl: number | null; alt: number | null }>({
    ctrl: null,
    alt: null,
  });
  const modLockedByHoldRef = useRef<{ ctrl: boolean; alt: boolean }>({
    ctrl: false,
    alt: false,
  });
  const modLastTapRef = useRef<{ ctrl: number; alt: number }>({ ctrl: 0, alt: 0 });
  const activePointersRef = useRef<Set<number>>(new Set());

  const stopRepeat = () => {
    if (repeatDelayRef.current !== null) {
      window.clearTimeout(repeatDelayRef.current);
      repeatDelayRef.current = null;
    }
    if (repeatIntervalRef.current !== null) {
      window.clearInterval(repeatIntervalRef.current);
      repeatIntervalRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      stopRepeat();
      if (modLongPressRef.current.ctrl !== null) {
        window.clearTimeout(modLongPressRef.current.ctrl);
      }
      if (modLongPressRef.current.alt !== null) {
        window.clearTimeout(modLongPressRef.current.alt);
      }
    };
  }, []);

  const sendKey = (seq: string) => {
    if (disabled) return;
    const cur = stateRef.current;
    const { output, consumeCtrl, consumeAlt } = applyTerminalModifiers(seq, cur);
    onSendSequence(output);
    if (consumeCtrl) {
      if (cur.ctrlHeld) usedRef.current.ctrl = true;
      if (cur.ctrl === 'sticky') setCtrlMode('off');
    }
    if (consumeAlt) {
      if (cur.altHeld) usedRef.current.alt = true;
      if (cur.alt === 'sticky') setAltMode('off');
    }
  };

  const handleRepeatPointerDown =
    (action: () => void) => (e: PointerEvent<HTMLButtonElement>) => {
      e.preventDefault();
      if (disabled) return;
      stopRepeat();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore if unsupported
      }
      action();
      repeatDelayRef.current = window.setTimeout(() => {
        repeatIntervalRef.current = window.setInterval(action, REPEAT_INTERVAL_MS);
      }, REPEAT_DELAY_MS);
    };

  const handleRepeatPointerUp = (e: PointerEvent<HTMLButtonElement>) => {
    stopRepeat();
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
  };

  const handleModPointerDown =
    (which: 'ctrl' | 'alt') => (e: PointerEvent<HTMLButtonElement>) => {
      e.preventDefault();
      if (disabled) return;
      activePointersRef.current.add(e.pointerId);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      usedRef.current[which] = false;
      modLockedByHoldRef.current[which] = false;
      if (which === 'ctrl') {
        setCtrlHeld(true);
      } else {
        setAltHeld(true);
      }

      if (modLongPressRef.current[which] !== null) {
        window.clearTimeout(modLongPressRef.current[which]!);
      }
      modLongPressRef.current[which] = window.setTimeout(() => {
        modLongPressRef.current[which] = null;
        if (!usedRef.current[which]) {
          modLockedByHoldRef.current[which] = true;
          if (which === 'ctrl') setCtrlMode('locked');
          else setAltMode('locked');
        }
      }, MOD_LONG_PRESS_MS);
    };

  const handleModPointerUp =
    (which: 'ctrl' | 'alt') => (e: PointerEvent<HTMLButtonElement>) => {
      e.preventDefault();
      if (!activePointersRef.current.delete(e.pointerId)) return;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
      if (modLongPressRef.current[which] !== null) {
        window.clearTimeout(modLongPressRef.current[which]!);
        modLongPressRef.current[which] = null;
      }

      const setMode = which === 'ctrl' ? setCtrlMode : setAltMode;
      const curMode = which === 'ctrl' ? stateRef.current.ctrl : stateRef.current.alt;
      if (which === 'ctrl') setCtrlHeld(false);
      else setAltHeld(false);

      // Long-press already transitioned into locked mode -> stay locked
      if (modLockedByHoldRef.current[which]) {
        modLockedByHoldRef.current[which] = false;
        return;
      }

      // A key was typed while physically holding Ctrl/Alt -> release cleanly to off
      if (usedRef.current[which]) {
        usedRef.current[which] = false;
        if (curMode !== 'locked') setMode('off');
        return;
      }

      // Short tap: double-tap -> locked; single-tap -> toggle off <-> sticky (or unlock)
      const now = Date.now();
      const prevTap = modLastTapRef.current[which];
      modLastTapRef.current[which] = now;
      if (curMode === 'locked') {
        setMode('off');
        modLastTapRef.current[which] = 0;
      } else if (now - prevTap < MOD_DOUBLE_TAP_MS) {
        setMode('locked');
        modLastTapRef.current[which] = 0;
      } else {
        setMode(curMode === 'off' ? 'sticky' : 'off');
      }
    };

  const handleModPointerCancel =
    (which: 'ctrl' | 'alt') => (e: PointerEvent<HTMLButtonElement>) => {
      activePointersRef.current.delete(e.pointerId);
      if (modLongPressRef.current[which] !== null) {
        window.clearTimeout(modLongPressRef.current[which]!);
        modLongPressRef.current[which] = null;
      }
      if (which === 'ctrl') setCtrlHeld(false);
      else setAltHeld(false);
    };

  const preventFocus = (e: MouseEvent) => e.preventDefault();

  const btnBase =
    'flex h-10 min-w-[44px] shrink-0 touch-manipulation items-center justify-center rounded-xl border border-white/10 bg-[#141c2b] px-2.5 font-mono text-xs font-medium text-slate-100 active:scale-95 active:bg-sky-500/30 disabled:opacity-40';

  const ctrlActive = ctrlMode !== 'off' || ctrlHeld;
  const altActive = altMode !== 'off' || altHeld;

  return (
    <div className="flex items-center gap-1.5 overflow-x-auto border-t border-white/10 bg-[#0d121c] px-2.5 py-2 select-none">
      <button
        type="button"
        disabled={disabled}
        onMouseDown={preventFocus}
        onPointerDown={handleRepeatPointerDown(() => sendKey('\x1b'))}
        onPointerUp={handleRepeatPointerUp}
        onPointerCancel={handleRepeatPointerUp}
        className={btnBase}
      >
        ESC
      </button>
      <button
        type="button"
        disabled={disabled}
        onMouseDown={preventFocus}
        onPointerDown={handleRepeatPointerDown(() => sendKey('\t'))}
        onPointerUp={handleRepeatPointerUp}
        onPointerCancel={handleRepeatPointerUp}
        className={btnBase}
      >
        TAB
      </button>
      <button
        type="button"
        disabled={disabled}
        onMouseDown={preventFocus}
        onPointerDown={handleModPointerDown('ctrl')}
        onPointerUp={handleModPointerUp('ctrl')}
        onPointerCancel={handleModPointerCancel('ctrl')}
        title="点按单次生效 · 长按或双击锁定 · 按住同时输入组合键"
        className={`${btnBase} gap-1 ${
          ctrlMode === 'locked'
            ? 'border-sky-400 bg-sky-500/35 text-sky-100 ring-1 ring-sky-400/70'
            : ctrlActive
              ? 'border-sky-400 bg-sky-500/25 text-sky-300'
              : ''
        }`}
      >
        <span>CTRL</span>
        {ctrlMode === 'locked' ? (
          <Lock className="h-2.5 w-2.5 text-sky-200" />
        ) : ctrlActive ? (
          <span className="h-1.5 w-1.5 rounded-full bg-sky-300" />
        ) : null}
      </button>
      <button
        type="button"
        disabled={disabled}
        onMouseDown={preventFocus}
        onPointerDown={handleModPointerDown('alt')}
        onPointerUp={handleModPointerUp('alt')}
        onPointerCancel={handleModPointerCancel('alt')}
        title="点按单次生效 · 长按或双击锁定 · 按住同时输入组合键"
        className={`${btnBase} gap-1 ${
          altMode === 'locked'
            ? 'border-violet-400 bg-violet-500/35 text-violet-100 ring-1 ring-violet-400/70'
            : altActive
              ? 'border-violet-400 bg-violet-500/25 text-violet-300'
              : ''
        }`}
      >
        <span>ALT</span>
        {altMode === 'locked' ? (
          <Lock className="h-2.5 w-2.5 text-violet-200" />
        ) : altActive ? (
          <span className="h-1.5 w-1.5 rounded-full bg-violet-300" />
        ) : null}
      </button>
      <button
        type="button"
        disabled={disabled}
        onMouseDown={preventFocus}
        onPointerDown={(e) => {
          e.preventDefault();
          if (!disabled) onSendSequence('\x03');
        }}
        className={`${btnBase} text-rose-300`}
        title="中断当前命令 (Ctrl+C)"
      >
        ^C
      </button>
      <button
        type="button"
        disabled={disabled}
        onMouseDown={preventFocus}
        onPointerDown={handleRepeatPointerDown(() => sendKey('\x1b[A'))}
        onPointerUp={handleRepeatPointerUp}
        onPointerCancel={handleRepeatPointerUp}
        className={btnBase}
        title="上方向键（支持长按连发）"
      >
        <ArrowUp className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        disabled={disabled}
        onMouseDown={preventFocus}
        onPointerDown={handleRepeatPointerDown(() => sendKey('\x1b[B'))}
        onPointerUp={handleRepeatPointerUp}
        onPointerCancel={handleRepeatPointerUp}
        className={btnBase}
        title="下方向键（支持长按连发）"
      >
        <ArrowDown className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        disabled={disabled}
        onMouseDown={preventFocus}
        onPointerDown={handleRepeatPointerDown(() => sendKey('\x1b[D'))}
        onPointerUp={handleRepeatPointerUp}
        onPointerCancel={handleRepeatPointerUp}
        className={btnBase}
        title="左方向键（支持长按连发）"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        disabled={disabled}
        onMouseDown={preventFocus}
        onPointerDown={handleRepeatPointerDown(() => sendKey('\x1b[C'))}
        onPointerUp={handleRepeatPointerUp}
        onPointerCancel={handleRepeatPointerUp}
        className={btnBase}
        title="右方向键（支持长按连发）"
      >
        <ArrowRight className="h-3.5 w-3.5" />
      </button>
      {['/', '-', '|', '~', '_'].map((ch) => (
        <button
          key={ch}
          type="button"
          disabled={disabled}
          onMouseDown={preventFocus}
          onPointerDown={handleRepeatPointerDown(() => sendKey(ch))}
          onPointerUp={handleRepeatPointerUp}
          onPointerCancel={handleRepeatPointerUp}
          className={btnBase}
        >
          {ch}
        </button>
      ))}
      {onOpenCommands && (
        <button
          type="button"
          onMouseDown={preventFocus}
          onClick={onOpenCommands}
          className={`${btnBase} border-sky-500/30 bg-sky-500/15 text-sky-300`}
          title={isEn ? 'Snippets' : '常用命令'}
        >
          <TerminalSquare className="mr-1 h-3.5 w-3.5" />
          {isEn ? 'Cmds' : '命令'}
        </button>
      )}
    </div>
  );
}
