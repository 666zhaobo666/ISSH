import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { KeyRound, X } from 'lucide-react';
import { isTauriRuntime } from '../transport/runtime';
import { isTouchDevice } from '../utils/touchEnv';
import { useI18n } from '../i18n';

export interface AuthPromptItem {
  prompt: string;
  echo: boolean;
}

export interface AuthPromptRequest {
  requestId: string;
  host: string;
  username: string;
  name?: string;
  instructions?: string;
  prompts: AuthPromptItem[];
  source?: 'tauri' | 'ws';
}

export const WS_AUTH_PROMPT_EVENT = 'issh-ws-auth-prompt';
export const WS_AUTH_PROMPT_REPLY_EVENT = 'issh-ws-auth-prompt-reply';

export function AuthPromptModal() {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [queue, setQueue] = useState<AuthPromptRequest[]>([]);
  const [answers, setAnswers] = useState<string[]>([]);

  useEffect(() => {
    let active = true;
    let unlistenTauri: (() => void) | null = null;

    if (isTauriRuntime()) {
      void listen<AuthPromptRequest>('ssh-auth-prompt', (event) => {
        if (!active) return;
        setQueue((prev) => [...prev, { ...event.payload, source: 'tauri' }]);
      }).then((fn) => {
        if (active) unlistenTauri = fn;
        else fn();
      });
    }

    const onWsPrompt = (ev: Event) => {
      const detail = (ev as CustomEvent<AuthPromptRequest>).detail;
      if (!detail) return;
      setQueue((prev) => [...prev, { ...detail, source: 'ws' }]);
    };
    window.addEventListener(WS_AUTH_PROMPT_EVENT, onWsPrompt);

    return () => {
      active = false;
      unlistenTauri?.();
      window.removeEventListener(WS_AUTH_PROMPT_EVENT, onWsPrompt);
    };
  }, []);

  const current = queue[0];

  useEffect(() => {
    if (current) {
      setAnswers(current.prompts.map(() => ''));
    }
  }, [current?.requestId]);

  if (!current) return null;

  const submit = async (cancelled: boolean) => {
    const req = current;
    const payloadAnswers = cancelled ? null : answers;
    setQueue((prev) => prev.slice(1));

    if (req.source === 'ws') {
      window.dispatchEvent(
        new CustomEvent(WS_AUTH_PROMPT_REPLY_EVENT, {
          detail: { requestId: req.requestId, answers: payloadAnswers },
        })
      );
      return;
    }

    try {
      await invoke('ssh_respond_auth_prompt', {
        requestId: req.requestId,
        answers: payloadAnswers,
      });
    } catch {
      // ignore
    }
  };

  return (
    <div className="fixed inset-0 z-[105] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit(false);
        }}
        className="jelly-modal-enter w-full max-w-md overflow-hidden rounded-[var(--issh-radius-modal)] border border-[var(--issh-line)] bg-[var(--issh-workspace)] text-xs text-[var(--issh-text)] shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[var(--issh-line)] px-5 py-4">
          <div className="flex items-start gap-2.5">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
              <KeyRound className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold">
                {current.name?.trim() || (isEn ? 'Interactive Verification (2FA)' : '交互式身份验证 (2FA / OTP)')}
              </h3>
              <p className="mt-0.5 font-mono text-[11px] text-[var(--issh-muted)]">
                {current.username}@{current.host}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void submit(true)}
            className="jelly-press flex h-7 w-7 items-center justify-center rounded-lg text-[var(--issh-muted)] hover:bg-white/10"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-5">
          {current.instructions?.trim() && (
            <div className="rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface)] px-3 py-2 text-[11.5px] leading-relaxed text-[var(--issh-muted)]">
              {current.instructions}
            </div>
          )}

          {current.prompts.map((item, idx) => (
            <div key={idx}>
              <label className="mb-1.5 block text-xs font-medium text-[var(--issh-text)]">
                {item.prompt || (isEn ? 'Verification Code / Password' : '验证码 / 密码')}
              </label>
              <input
                type={item.echo ? 'text' : 'password'}
                autoFocus={idx === 0 && !isTouchDevice()}
                value={answers[idx] ?? ''}
                onChange={(e) => {
                  const val = e.target.value;
                  setAnswers((prev) => prev.map((v, i) => (i === idx ? val : v)));
                }}
                className="w-full rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] px-3 py-2 font-mono text-xs text-[var(--issh-text)] outline-none focus:border-emerald-500/60"
              />
            </div>
          ))}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--issh-line)] px-5 py-3">
          <button
            type="button"
            onClick={() => void submit(true)}
            className="jelly-press rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] px-3.5 py-1.5 text-xs text-[var(--issh-muted)] hover:bg-white/5"
          >
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="submit"
            className="jelly-press rounded-[var(--issh-radius-ctrl)] bg-emerald-500 px-4 py-1.5 text-xs font-medium text-white hover:bg-emerald-400"
          >
            {isEn ? 'Submit' : '确认提交'}
          </button>
        </div>
      </form>
    </div>
  );
}
