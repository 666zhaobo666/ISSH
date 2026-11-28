import { useRef, useState } from 'react';
import type { SshKey } from '@issh/core';
import {
  addSshKey,
  deleteSshKey,
  updateSshKey,
  useSshKeys,
} from '../keys/sshKeyStore';
import { generateEd25519Key } from '../keys/sshKeyGen';
import {
  Check,
  Copy,
  FileKey2,
  KeyRound,
  Pencil,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';

function detectKeyType(k: SshKey): string {
  const src = `${k.publicKey ?? ''}\n${k.privateKey}`;
  if (src.includes('ssh-ed25519')) return 'Ed25519';
  if (src.includes('ssh-rsa') || src.includes('RSA PRIVATE KEY')) return 'RSA';
  if (src.includes('ecdsa') || src.includes('EC PRIVATE KEY')) return 'ECDSA';
  return '未知类型';
}

function fmtDate(ts: number): string {
  try {
    return new Date(ts).toLocaleDateString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    return '';
  }
}

export function SshKeyManager() {
  const keys = useSshKeys();
  const [genOpen, setGenOpen] = useState(false);
  const [genName, setGenName] = useState('');
  const [genBusy, setGenBusy] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [importName, setImportName] = useState('');
  const [importKey, setImportKey] = useState('');
  const [importFileName, setImportFileName] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const importFileRef = useRef<HTMLInputElement>(null);

  const [viewKey, setViewKey] = useState<SshKey | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const [editKey, setEditKey] = useState<SshKey | null>(null);
  const [editName, setEditName] = useState('');

  const showCopied = () => {
    setCopied(true);
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 1400);
  };

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showCopied();
    } catch {
      // clipboard may be blocked; ignore
    }
  };

  const handleGenerate = async () => {
    setGenBusy(true);
    setGenError(null);
    try {
      const key = await generateEd25519Key(genName);
      addSshKey(key);
      setGenOpen(false);
      setGenName('');
      setViewKey(key);
    } catch (err) {
      setGenError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenBusy(false);
    }
  };

  const handleImport = () => {
    const content = importKey.trim();
    if (!content) {
      setImportError('请粘贴私钥内容');
      return;
    }
    if (!content.includes('PRIVATE KEY')) {
      setImportError('内容不是有效的私钥（缺少 PRIVATE KEY 标记）');
      return;
    }
    const now = Date.now();
    addSshKey({
      id: crypto.randomUUID(),
      name: importName.trim() || importFileName || '导入的密钥',
      privateKey: content,
      publicKey: undefined,
      passphrase: undefined,
      createdAt: now,
      updatedAt: now,
    });
    setImportOpen(false);
    setImportName('');
    setImportKey('');
    setImportFileName(null);
    setImportError(null);
  };

  const handleDelete = (key: SshKey) => {
    if (window.confirm(`确定删除密钥「${key.name}」吗？此操作不可撤销。`)) {
      deleteSshKey(key.id);
    }
  };

  const handleSaveEdit = () => {
    if (!editKey) return;
    updateSshKey(editKey.id, { name: editName.trim() || editKey.name });
    setEditKey(null);
  };

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setGenOpen(true)}
          className="flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-2 text-xs font-medium text-white transition hover:bg-sky-400"
        >
          <Plus className="h-3.5 w-3.5" />
          生成密钥
        </button>
        <button
          type="button"
          onClick={() => setImportOpen(true)}
          className="flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-xs text-slate-200 transition hover:bg-white/10"
        >
          <Upload className="h-3.5 w-3.5" />
          导入密钥
        </button>
        {copied && (
          <span className="flex items-center gap-1 rounded-md bg-emerald-500/15 px-2 py-1 text-[11px] text-emerald-300">
            <Check className="h-3 w-3" /> 已复制
          </span>
        )}
      </div>

      {/* Key list */}
      {keys.length === 0 ? (
        <div className="rounded-xl border border-dashed border-white/10 px-4 py-10 text-center text-slate-500">
          <KeyRound className="mx-auto mb-2 h-8 w-8 opacity-40" />
          <p className="text-xs">还没有受管密钥</p>
          <p className="mt-1 text-[11px] text-slate-600">
            点击「生成密钥」创建 Ed25519 密钥对，或「导入密钥」加入已有私钥
          </p>
        </div>
      ) : (
        <ul className="space-y-2">
          {keys.map((k) => (
            <li
              key={k.id}
              className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/5 px-3 py-2.5"
            >
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400">
                <FileKey2 className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium text-white">{k.name}</div>
                <div className="mt-0.5 text-[11px] text-slate-500">
                  {detectKeyType(k)} · 创建于 {fmtDate(k.createdAt)}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {k.publicKey && (
                  <button
                    type="button"
                    onClick={() => setViewKey(k)}
                    title="查看公钥"
                    className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-sky-300"
                  >
                    <KeyRound className="h-4 w-4" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setEditKey(k);
                    setEditName(k.name);
                  }}
                  title="编辑备注"
                  className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-sky-300"
                >
                  <Pencil className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => handleDelete(k)}
                  title="删除"
                  className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-rose-400"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {/* Generate modal */}
      {genOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-xl border border-white/15 bg-[#111827] p-5">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">生成 Ed25519 密钥对</h3>
              <button
                type="button"
                onClick={() => setGenOpen(false)}
                className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <label className="mb-1 block text-slate-400">密钥备注</label>
            <input
              value={genName}
              onChange={(e) => setGenName(e.target.value)}
              placeholder="例如：香港生产机"
              className="mb-3 w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-sky-500"
            />
            {genError && (
              <div className="mb-3 rounded bg-rose-500/15 px-2.5 py-1.5 text-[11px] text-rose-300">
                {genError}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setGenOpen(false)}
                className="rounded-lg border border-white/10 px-3 py-2 text-xs text-slate-300 hover:bg-white/5"
              >
                取消
              </button>
              <button
                type="button"
                disabled={genBusy}
                onClick={handleGenerate}
                className="rounded-lg bg-sky-500 px-3 py-2 text-xs font-medium text-white transition hover:bg-sky-400 disabled:opacity-50"
              >
                {genBusy ? '生成中…' : '生成'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Import modal */}
      {importOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-xl border border-white/15 bg-[#111827] p-5">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">导入私钥</h3>
              <button
                type="button"
                onClick={() => setImportOpen(false)}
                className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-slate-400">密钥备注</label>
                <input
                  value={importName}
                  onChange={(e) => setImportName(e.target.value)}
                  placeholder="例如：公司跳板机"
                  className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-sky-500"
                />
              </div>
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-slate-400">私钥内容</label>
                  <button
                    type="button"
                    onClick={() => importFileRef.current?.click()}
                    className="flex items-center gap-1 rounded border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-sky-300 hover:bg-white/10"
                  >
                    <Upload className="h-3 w-3" /> 选择文件
                  </button>
                  <input
                    ref={importFileRef}
                    type="file"
                    className="hidden"
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      const txt = await f.text();
                      setImportKey(txt.trim());
                      setImportFileName(f.name);
                      if (!importName.trim()) setImportName(f.name);
                      e.target.value = '';
                    }}
                  />
                </div>
                <textarea
                  rows={5}
                  value={importKey}
                  onChange={(e) => setImportKey(e.target.value)}
                  placeholder="粘贴 -----BEGIN ... PRIVATE KEY----- 内容"
                  className="w-full resize-y rounded-lg border border-white/10 bg-white/5 px-3 py-2 font-mono text-[11px] text-slate-200 outline-none focus:border-sky-500"
                />
              </div>
              {importError && (
                <div className="rounded bg-rose-500/15 px-2.5 py-1.5 text-[11px] text-rose-300">
                  {importError}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setImportOpen(false)}
                  className="rounded-lg border border-white/10 px-3 py-2 text-xs text-slate-300 hover:bg-white/5"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={handleImport}
                  className="rounded-lg bg-sky-500 px-3 py-2 text-xs font-medium text-white transition hover:bg-sky-400"
                >
                  导入
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Public key viewer */}
      {viewKey && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-xl border border-white/15 bg-[#111827] p-5">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">
                公钥 — {viewKey.name}
              </h3>
              <button
                type="button"
                onClick={() => setViewKey(null)}
                className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mb-2 text-[11px] text-slate-500">
              将此公钥粘贴到服务器上的 <code className="text-sky-300">~/.ssh/authorized_keys</code>
            </p>
            <pre className="mb-3 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-white/10 bg-black/40 px-3 py-2 font-mono text-[11px] text-emerald-300">
              {viewKey.publicKey || '（该密钥未保存公钥）'}
            </pre>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setViewKey(null)}
                className="rounded-lg border border-white/10 px-3 py-2 text-xs text-slate-300 hover:bg-white/5"
              >
                关闭
              </button>
              {viewKey.publicKey && (
                <button
                  type="button"
                  onClick={() => copyText(viewKey.publicKey!)}
                  className="flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-2 text-xs font-medium text-white transition hover:bg-sky-400"
                >
                  <Copy className="h-3.5 w-3.5" /> 复制公钥
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Edit name modal */}
      {editKey && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-xl border border-white/15 bg-[#111827] p-5">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">编辑密钥备注</h3>
              <button
                type="button"
                onClick={() => setEditKey(null)}
                className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <input
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              className="mb-3 w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-sky-500"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditKey(null)}
                className="rounded-lg border border-white/10 px-3 py-2 text-xs text-slate-300 hover:bg-white/5"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleSaveEdit}
                className="rounded-lg bg-sky-500 px-3 py-2 text-xs font-medium text-white transition hover:bg-sky-400"
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
