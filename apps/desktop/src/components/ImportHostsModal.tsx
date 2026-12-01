import { useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Check, FileUp, FolderOpen, Server, X } from 'lucide-react';
import type { HostConfig } from '@issh/core';
import { useI18n } from '../i18n';
import { isTauriRuntime } from '../transport/runtime';
import {
  materializeImportedHosts,
  parseExternalHostsText,
  type ParsedImportHost,
} from '../utils/hostImporter';

interface ImportHostsModalProps {
  open: boolean;
  existingHosts: HostConfig[];
  onImport: (newHosts: HostConfig[]) => void;
  onClose: () => void;
}

export function ImportHostsModal({
  open,
  existingHosts,
  onImport,
  onClose,
}: ImportHostsModalProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const fileRef = useRef<HTMLInputElement>(null);
  const [rawText, setRawText] = useState('');
  const [parsed, setParsed] = useState<ParsedImportHost[]>([]);
  const [selectedIdx, setSelectedIdx] = useState<Set<number>>(new Set());
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const applyParsedText = (text: string) => {
    setError(null);
    setRawText(text);
    const list = parseExternalHostsText(text);
    setParsed(list);
    setSelectedIdx(new Set(list.map((_, i) => i)));
    if (list.length === 0 && text.trim()) {
      setError(
        isEn
          ? 'No SSH hosts detected. Supports OpenSSH config, MobaXterm .mxtsessions, or FinalShell JSON.'
          : '未识别到有效主机配置。支持 OpenSSH ~/.ssh/config、MobaXterm (.mxtsessions) 与 FinalShell JSON。'
      );
    }
  };

  const handleReadDefaultSshConfig = async () => {
    setError(null);
    try {
      const content = await invoke<string>('read_default_ssh_config');
      applyParsedText(content);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleFileChange = async (file: File | null) => {
    if (!file) return;
    try {
      const text = await file.text();
      applyParsedText(text);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const toggleIdx = (i: number) => {
    setSelectedIdx((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  };

  const handleConfirmImport = () => {
    const chosen = parsed.filter((_, i) => selectedIdx.has(i));
    if (chosen.length === 0) return;
    const hosts = materializeImportedHosts(chosen, existingHosts);
    onImport(hosts);
    onClose();
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="jelly-modal-enter flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-[var(--issh-radius-modal)] border border-[var(--issh-line)] bg-[var(--issh-workspace)] text-xs text-[var(--issh-text)] shadow-2xl"
      >
        <header className="flex shrink-0 items-center justify-between border-b border-[var(--issh-line)] px-5 py-3.5">
          <div>
            <h3 className="text-sm font-semibold">
              {isEn ? 'Import Hosts' : '导入外部主机配置'}
            </h3>
            <p className="mt-0.5 text-[11px] text-[var(--issh-muted)]">
              {isEn
                ? 'Supports OpenSSH (~/.ssh/config), MobaXterm (.mxtsessions), and FinalShell JSON.'
                : '自动识别 OpenSSH (~/.ssh/config)、MobaXterm (.mxtsessions) 与 FinalShell JSON。'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="jelly-press flex h-7 w-7 items-center justify-center rounded-lg text-[var(--issh-muted)] hover:bg-white/10"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          <div className="flex flex-wrap items-center gap-2">
            {isTauriRuntime() && (
              <button
                type="button"
                onClick={() => void handleReadDefaultSshConfig()}
                className="jelly-press inline-flex items-center gap-1.5 rounded-[var(--issh-radius-ctrl)] border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 font-medium text-emerald-300 hover:bg-emerald-500 hover:text-white"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {isEn ? 'Load ~/.ssh/config' : '一键读取本机 ~/.ssh/config'}
              </button>
            )}
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="jelly-press inline-flex items-center gap-1.5 rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] px-3 py-1.5 text-[var(--issh-text)] hover:bg-[var(--issh-surface-soft)]"
            >
              <FileUp className="h-3.5 w-3.5" />
              {isEn ? 'Choose Config File' : '选择配置文件'}
            </button>
            <input
              ref={fileRef}
              type="file"
              className="hidden"
              onChange={(e) => {
                void handleFileChange(e.target.files?.[0] ?? null);
                e.target.value = '';
              }}
            />
          </div>

          <textarea
            rows={4}
            value={rawText}
            onChange={(e) => applyParsedText(e.target.value)}
            placeholder={
              isEn
                ? 'Or paste OpenSSH config / MobaXterm .mxtsessions / FinalShell JSON here...'
                : '或直接粘贴 ~/.ssh/config、MobaXterm .mxtsessions 或 FinalShell JSON 内容...'
            }
            className="w-full rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-terminal)] p-3 font-mono text-[11px] text-[var(--issh-text)] outline-none focus:border-emerald-500/60"
          />

          {error && (
            <div className="rounded-lg border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-[11px] text-rose-300">
              {error}
            </div>
          )}

          {parsed.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-[11px] text-[var(--issh-muted)]">
                <span>
                  {isEn
                    ? `Detected ${parsed.length} host(s) (${selectedIdx.size} selected)`
                    : `共识别到 ${parsed.length} 台主机（已选 ${selectedIdx.size} 台）`}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedIdx(
                      selectedIdx.size === parsed.length
                        ? new Set()
                        : new Set(parsed.map((_, i) => i))
                    )
                  }
                  className="text-emerald-400 hover:underline"
                >
                  {selectedIdx.size === parsed.length
                    ? isEn
                      ? 'Unselect All'
                      : '取消全选'
                    : isEn
                      ? 'Select All'
                      : '全选'}
                </button>
              </div>
              <div className="max-h-56 divide-y divide-[var(--issh-line-subtle)] overflow-y-auto rounded-[var(--issh-radius-card)] border border-[var(--issh-line)] bg-[var(--issh-surface)]">
                {parsed.map((item, idx) => {
                  const checked = selectedIdx.has(idx);
                  return (
                    <button
                      key={`${item.name}-${idx}`}
                      type="button"
                      onClick={() => toggleIdx(idx)}
                      className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-[var(--issh-surface-soft)]"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Server className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate font-medium text-[var(--issh-text)]">
                              {item.name}
                            </span>
                            {item.jumpHostAlias && (
                              <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] text-violet-300">
                                Jump: {item.jumpHostAlias}
                              </span>
                            )}
                          </div>
                          <div className="truncate font-mono text-[10.5px] text-[var(--issh-muted)]">
                            {item.username}@{item.host}:{item.port}
                          </div>
                        </div>
                      </div>
                      <span
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                          checked
                            ? 'border-emerald-400 bg-emerald-500 text-white'
                            : 'border-[var(--issh-line)]'
                        }`}
                      >
                        {checked && <Check className="h-3 w-3" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--issh-line)] px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="jelly-press rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] px-4 py-1.5 text-[var(--issh-muted)] hover:bg-white/5"
          >
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="button"
            disabled={selectedIdx.size === 0}
            onClick={handleConfirmImport}
            className="jelly-press rounded-[var(--issh-radius-ctrl)] bg-emerald-500 px-4 py-1.5 font-medium text-white hover:bg-emerald-400 disabled:opacity-40"
          >
            {isEn ? `Import (${selectedIdx.size})` : `确认导入 (${selectedIdx.size})`}
          </button>
        </footer>
      </div>
    </div>
  );
}
