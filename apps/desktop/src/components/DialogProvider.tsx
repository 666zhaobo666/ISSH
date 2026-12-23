import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AlertTriangle, HelpCircle, X } from 'lucide-react';
import { isTouchDevice } from '../utils/touchEnv';

interface ConfirmOptions {
  title?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

interface PromptOptions {
  title: string;
  message?: string;
  defaultValue?: string;
  placeholder?: string;
  confirmText?: string;
}

interface DialogContextValue {
  confirm: (opts: ConfirmOptions | string) => Promise<boolean>;
  prompt: (opts: PromptOptions) => Promise<string | null>;
}

const DialogContext = createContext<DialogContextValue | null>(null);

export function useDialog(): DialogContextValue {
  const ctx = useContext(DialogContext);
  if (!ctx) {
    throw new Error('useDialog must be used inside DialogProvider');
  }
  return ctx;
}

type ActiveDialog =
  | { kind: 'confirm'; opts: ConfirmOptions }
  | { kind: 'prompt'; opts: PromptOptions; value: string };

export function DialogProvider({ children }: { children: ReactNode }) {
  const [dialog, setDialog] = useState<ActiveDialog | null>(null);
  const resolverRef = useRef<((val: unknown) => void) | null>(null);

  const confirm = useCallback((input: ConfirmOptions | string) => {
    const opts: ConfirmOptions =
      typeof input === 'string' ? { message: input } : input;
    return new Promise<boolean>((resolve) => {
      resolverRef.current = resolve as (v: unknown) => void;
      setDialog({ kind: 'confirm', opts });
    });
  }, []);

  const prompt = useCallback((opts: PromptOptions) => {
    return new Promise<string | null>((resolve) => {
      resolverRef.current = resolve as (v: unknown) => void;
      setDialog({ kind: 'prompt', opts, value: opts.defaultValue ?? '' });
    });
  }, []);

  const closeWith = (val: unknown) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setDialog(null);
    resolve?.(val);
  };

  return (
    <DialogContext.Provider value={{ confirm, prompt }}>
      {children}

      {dialog && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4 backdrop-blur-md">
          <div className="jelly-modal-enter issh-card-surface w-full max-w-sm overflow-hidden rounded-[24px] text-xs text-slate-200 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[var(--issh-line)] px-5 py-3.5">
              <div className="flex items-center gap-2 text-sm font-bold tracking-tight text-white">
                {dialog.kind === 'confirm' && dialog.opts.danger ? (
                  <AlertTriangle className="h-4 w-4 text-[#E55353]" />
                ) : (
                  <HelpCircle className="h-4 w-4 text-[#7B87F5]" />
                )}
                <span>
                  {dialog.opts.title ??
                    (dialog.kind === 'confirm' ? '确认操作' : '请输入')}
                </span>
              </div>
              <button
                type="button"
                onClick={() =>
                  closeWith(dialog.kind === 'confirm' ? false : null)
                }
                className="rounded-xl p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {dialog.kind === 'confirm' ? (
              <div className="p-5">
                <p className="text-[13px] leading-relaxed text-slate-300">
                  {dialog.opts.message}
                </p>
                <div className="mt-5 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => closeWith(false)}
                    className="jelly-press rounded-xl border border-[var(--issh-line)] px-4 py-2 text-xs font-medium text-slate-300 hover:bg-white/5"
                  >
                    {dialog.opts.cancelText ?? '取消'}
                  </button>
                  <button
                    type="button"
                    autoFocus={!isTouchDevice()}
                    onClick={() => closeWith(true)}
                    className={`jelly-press rounded-xl px-4 py-2 text-xs font-semibold text-white transition ${
                      dialog.opts.danger
                        ? 'bg-[#E55353] hover:bg-[#CC4343]'
                        : 'bg-[#5B6AF0] hover:bg-[#4756D9] shadow-md shadow-[#5B6AF0]/25'
                    }`}
                  >
                    {dialog.opts.confirmText ?? '确定'}
                  </button>
                </div>
              </div>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  closeWith(dialog.value);
                }}
                className="p-5"
              >
                {dialog.opts.message && (
                  <p className="mb-2.5 text-slate-400">{dialog.opts.message}</p>
                )}
                <input
                  autoFocus={!isTouchDevice()}
                  value={dialog.value}
                  onChange={(e) =>
                    setDialog((d) =>
                      d && d.kind === 'prompt'
                        ? { ...d, value: e.target.value }
                        : d
                    )
                  }
                  placeholder={dialog.opts.placeholder}
                  className="w-full rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-3.5 py-2.5 text-sm text-slate-200 outline-none focus:border-[#7B87F5]"
                />
                <div className="mt-4 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => closeWith(null)}
                    className="jelly-press rounded-xl border border-[var(--issh-line)] px-4 py-2 text-xs font-medium text-slate-300 hover:bg-white/5"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="jelly-press rounded-xl bg-[#5B6AF0] px-4 py-2 text-xs font-semibold text-white shadow-md shadow-[#5B6AF0]/25 hover:bg-[#4756D9]"
                  >
                    {dialog.opts.confirmText ?? '确定'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </DialogContext.Provider>
  );
}
