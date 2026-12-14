import { useEffect, useMemo, useRef, useState } from 'react';
import type { HostConfig, SshKey } from '@issh/core';
import {
  addSshKey,
  deleteSshKey,
  resolveHostForConnect,
  updateSshKey,
  useSshKeys,
} from '../keys/sshKeyStore';
import {
  generateSshKey,
  type SshKeyAlgorithm,
} from '../keys/sshKeyGen';
import { useDialog } from './DialogProvider';
import { appTransport } from '../transport';
import { PROFILE_LOCAL_CHANGED_EVENT } from '../cloud/syncEngine';
import { pushBackHandler } from '../utils/backStack';
import {
  Check,
  Copy,
  Download,
  FileKey2,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  Search,
  Send,
  Server,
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

function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function loadSavedHosts(): HostConfig[] {
  try {
    const raw = localStorage.getItem('issh.hosts.v1');
    return raw ? (JSON.parse(raw) as HostConfig[]) : [];
  } catch {
    return [];
  }
}

export function SshKeyManager() {
  const { confirm } = useDialog();
  const keys = useSshKeys();
  const [genOpen, setGenOpen] = useState(false);
  const [genName, setGenName] = useState('');
  const [genComment, setGenComment] = useState('');
  const [genAlgo, setGenAlgo] = useState<SshKeyAlgorithm>('ed25519');
  const [genBusy, setGenBusy] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [importName, setImportName] = useState('');
  const [importKey, setImportKey] = useState('');
  const [importPassphrase, setImportPassphrase] = useState('');
  const [importFileName, setImportFileName] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const importFileRef = useRef<HTMLInputElement>(null);

  const [viewKey, setViewKey] = useState<SshKey | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const [editKey, setEditKey] = useState<SshKey | null>(null);
  const [editName, setEditName] = useState('');

  // One-click deploy public key to host (ssh-copy-id)
  const [deployKey, setDeployKey] = useState<SshKey | null>(null);
  const [deployHosts, setDeployHosts] = useState<HostConfig[]>([]);
  const [deployQuery, setDeployQuery] = useState('');
  const [switchToKeyAuth, setSwitchToKeyAuth] = useState(true);
  const [deployingHostId, setDeployingHostId] = useState<string | null>(null);
  const [deployResults, setDeployResults] = useState<
    Record<string, { ok: boolean; msg: string }>
  >({});

  const hasSubModal = Boolean(genOpen || importOpen || viewKey || editKey || deployKey);
  useEffect(() => {
    if (!hasSubModal) return;
    return pushBackHandler(() => {
      if (deployKey) {
        setDeployKey(null);
        return true;
      }
      if (viewKey) {
        setViewKey(null);
        return true;
      }
      if (editKey) {
        setEditKey(null);
        return true;
      }
      if (importOpen) {
        setImportOpen(false);
        return true;
      }
      if (genOpen) {
        setGenOpen(false);
        return true;
      }
      return false;
    });
  }, [hasSubModal, deployKey, viewKey, editKey, importOpen, genOpen]);

  const filteredDeployHosts = useMemo(() => {
    const q = deployQuery.trim().toLowerCase();
    if (!q) return deployHosts;
    return deployHosts.filter(
      (h) =>
        h.name.toLowerCase().includes(q) ||
        h.host.toLowerCase().includes(q) ||
        h.username.toLowerCase().includes(q)
    );
  }, [deployHosts, deployQuery]);

  const openDeployModal = (k: SshKey) => {
    setDeployHosts(loadSavedHosts());
    setDeployQuery('');
    setDeployResults({});
    setDeployKey(k);
  };

  const handleDeployToHost = async (host: HostConfig) => {
    if (!deployKey?.publicKey || deployingHostId) return;
    setDeployingHostId(host.id);
    setDeployResults((prev) => {
      const next = { ...prev };
      delete next[host.id];
      return next;
    });

    let sid: string | null = null;
    try {
      const resolved = resolveHostForConnect(host);
      sid = await appTransport.connect(resolved, { cols: 80, rows: 24 });
      const pubLine = deployKey.publicKey.trim().replace(/'/g, "'\\''");
      const cmd =
        `mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && ` +
        `(grep -qxF '${pubLine}' ~/.ssh/authorized_keys || printf '%s\\n' '${pubLine}' >> ~/.ssh/authorized_keys)`;
      const res = await appTransport.exec(sid, cmd, { timeoutMs: 15000 });
      if (res.exitCode !== 0) {
        throw new Error(res.stderr?.trim() || `远端返回错误码 ${res.exitCode}`);
      }

      if (switchToKeyAuth) {
        const all = loadSavedHosts();
        const updated = all.map((h) =>
          h.id === host.id
            ? {
                ...h,
                auth: { type: 'managedKey' as const, keyId: deployKey.id },
                updatedAt: Date.now(),
              }
            : h
        );
        const serialized = JSON.stringify(updated);
        localStorage.setItem('issh.hosts.v1', serialized);
        setDeployHosts(updated);
        try {
          window.dispatchEvent(
            new StorageEvent('storage', { key: 'issh.hosts.v1', newValue: serialized })
          );
        } catch {
          // ignore
        }
        window.dispatchEvent(new CustomEvent(PROFILE_LOCAL_CHANGED_EVENT));
      }

      setDeployResults((prev) => ({
        ...prev,
        [host.id]: {
          ok: true,
          msg: switchToKeyAuth ? '部署成功，已切换为该密钥登录' : '公钥部署成功',
        },
      }));
    } catch (err) {
      setDeployResults((prev) => ({
        ...prev,
        [host.id]: {
          ok: false,
          msg: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      if (sid) {
        void appTransport.disconnect(sid).catch(() => {});
      }
      setDeployingHostId(null);
    }
  };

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
      const key = await generateSshKey(genName, genAlgo, genComment);
      addSshKey(key);
      setGenOpen(false);
      setGenName('');
      setGenComment('');
      setViewKey(key);
    } catch (err) {
      setGenError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenBusy(false);
    }
  };

  const handleImport = () => {
    const content = importKey.replace(/\r\n?/g, '\n').trim();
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
      passphrase: importPassphrase || undefined,
      createdAt: now,
      updatedAt: now,
    });
    setImportOpen(false);
    setImportName('');
    setImportKey('');
    setImportPassphrase('');
    setImportFileName(null);
    setImportError(null);
  };

  const handleDelete = (key: SshKey) => {
    let referencedNames: string[] = [];
    try {
      const raw = localStorage.getItem('issh.hosts.v1');
      if (raw) {
        const hosts = JSON.parse(raw) as HostConfig[];
        referencedNames = hosts
          .filter((h) => h.auth.type === 'managedKey' && h.auth.keyId === key.id)
          .map((h) => h.name);
      }
    } catch {
      // ignore storage read error
    }
    const refWarn =
      referencedNames.length > 0
        ? `\n\n注意：当前有 ${referencedNames.length} 台主机（${referencedNames.slice(0, 3).join('、')}${referencedNames.length > 3 ? ' 等' : ''}）正在使用此密钥，删除后这些主机将无法直接登录。`
        : '';
    void confirm({
      title: '删除 SSH 密钥',
      message: `确定删除密钥「${key.name}」吗？此操作不可撤销。${refWarn}`,
      confirmText: '删除',
      danger: true,
    }).then((ok) => {
      if (ok) deleteSshKey(key.id);
    });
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
                  <>
                    <button
                      type="button"
                      onClick={() => openDeployModal(k)}
                      title="一键部署公钥到主机"
                      className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-emerald-300"
                    >
                      <Send className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewKey(k)}
                      title="查看公钥 / 导出密钥"
                      className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-sky-300"
                    >
                      <KeyRound className="h-4 w-4" />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() =>
                    downloadTextFile(
                      `${k.name.replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, '_')}.pem`,
                      k.privateKey
                    )
                  }
                  title="导出私钥 (.pem)"
                  className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/10 hover:text-sky-300"
                >
                  <Download className="h-4 w-4" />
                </button>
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
              <h3 className="text-sm font-semibold text-white">生成 SSH 密钥对</h3>
              <button
                type="button"
                onClick={() => setGenOpen(false)}
                className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <label className="mb-1 block text-slate-400">加密算法</label>
            <div className="mb-3 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setGenAlgo('ed25519')}
                className={`rounded-lg border px-3 py-2 text-left transition ${
                  genAlgo === 'ed25519'
                    ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
                    : 'border-white/10 bg-white/5 text-slate-400 hover:bg-white/10'
                }`}
              >
                <div className="text-xs font-semibold">Ed25519（推荐）</div>
                <div className="mt-0.5 text-[10px] opacity-75">更安全 · 极速握手</div>
              </button>
              <button
                type="button"
                onClick={() => setGenAlgo('rsa-4096')}
                className={`rounded-lg border px-3 py-2 text-left transition ${
                  genAlgo === 'rsa-4096'
                    ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
                    : 'border-white/10 bg-white/5 text-slate-400 hover:bg-white/10'
                }`}
              >
                <div className="text-xs font-semibold">RSA-4096</div>
                <div className="mt-0.5 text-[10px] opacity-75">兼容老旧服务器/设备</div>
              </button>
            </div>
            <label className="mb-1 block text-slate-400">密钥备注</label>
            <input
              value={genName}
              onChange={(e) => setGenName(e.target.value)}
              placeholder="例如：香港生产机"
              className="mb-3 w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-sky-500"
            />
            <label className="mb-1 block text-slate-400">用户名 / 邮箱</label>
            <input
              value={genComment}
              onChange={(e) => setGenComment(e.target.value)}
              placeholder="例如：ubuntu 或 user@example.com"
              className="mb-3 w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 font-mono text-xs text-slate-200 outline-none focus:border-sky-500"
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
              <div>
                <label className="mb-1 block text-slate-400">
                  私钥口令 Passphrase（可选，无密码留空）
                </label>
                <input
                  type="password"
                  value={importPassphrase}
                  onChange={(e) => setImportPassphrase(e.target.value)}
                  placeholder="如果私钥有密码保护，请在此填写"
                  className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-sky-500"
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
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => setViewKey(null)}
                className="rounded-lg border border-white/10 px-3 py-2 text-xs text-slate-300 hover:bg-white/5"
              >
                关闭
              </button>
              <button
                type="button"
                onClick={() =>
                  downloadTextFile(
                    `${viewKey.name.replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, '_')}.pem`,
                    viewKey.privateKey
                  )
                }
                className="flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-xs text-slate-200 transition hover:bg-white/10"
              >
                <Download className="h-3.5 w-3.5" /> 导出私钥
              </button>
              {viewKey.publicKey && (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      downloadTextFile(
                        `${viewKey.name.replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, '_')}.pub`,
                        `${viewKey.publicKey}\n`
                      )
                    }
                    className="flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-xs text-slate-200 transition hover:bg-white/10"
                  >
                    <Download className="h-3.5 w-3.5" /> 导出公钥
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const target = viewKey;
                      setViewKey(null);
                      openDeployModal(target);
                    }}
                    className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-2 text-xs font-medium text-white transition hover:bg-emerald-400"
                  >
                    <Send className="h-3.5 w-3.5" /> 一键部署到主机
                  </button>
                  <button
                    type="button"
                    onClick={() => copyText(viewKey.publicKey!)}
                    className="flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-2 text-xs font-medium text-white transition hover:bg-sky-400"
                  >
                    <Copy className="h-3.5 w-3.5" /> 复制公钥
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* One-click deploy public key to host modal */}
      {deployKey && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
          onClick={() => setDeployKey(null)}
        >
          <div
            className="flex max-h-[82vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-white/15 bg-[#111827] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-3">
              <div className="min-w-0">
                <h3 className="truncate text-sm font-semibold text-white">
                  一键部署公钥 — {deployKey.name}
                </h3>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  自动写入远端 <code className="text-sky-300">~/.ssh/authorized_keys</code> 并修正权限
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDeployKey(null)}
                className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="shrink-0 space-y-2.5 border-b border-white/10 px-4 py-3">
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                <input
                  value={deployQuery}
                  onChange={(e) => setDeployQuery(e.target.value)}
                  placeholder="搜索目标主机名称或 IP…"
                  className="w-full rounded-lg border border-white/10 bg-white/5 py-1.5 pl-8 pr-3 text-xs text-slate-200 outline-none focus:border-sky-500"
                />
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-[11px] text-slate-300">
                <input
                  type="checkbox"
                  checked={switchToKeyAuth}
                  onChange={(e) => setSwitchToKeyAuth(e.target.checked)}
                  className="accent-emerald-500"
                />
                <span>部署成功后，自动将该主机的认证方式切换为使用此密钥登录</span>
              </label>
            </div>

            <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-3">
              {filteredDeployHosts.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-500">
                  {deployHosts.length === 0 ? '还没有保存的主机，请先添加主机' : '没有匹配的主机'}
                </div>
              ) : (
                filteredDeployHosts.map((h) => {
                  const busy = deployingHostId === h.id;
                  const res = deployResults[h.id];
                  const alreadyUsing =
                    h.auth.type === 'managedKey' && h.auth.keyId === deployKey.id;
                  return (
                    <div
                      key={h.id}
                      className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400">
                            <Server className="h-4 w-4" />
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-xs font-medium text-white">
                                {h.name}
                              </span>
                              {alreadyUsing && (
                                <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">
                                  已绑定
                                </span>
                              )}
                            </div>
                            <div className="truncate font-mono text-[11px] text-slate-400">
                              {h.username}@{h.host}:{h.port}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={Boolean(deployingHostId)}
                          onClick={() => void handleDeployToHost(h)}
                          className="flex shrink-0 items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-400 disabled:opacity-50"
                        >
                          {busy ? (
                            <>
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              部署中…
                            </>
                          ) : (
                            <>
                              <Send className="h-3.5 w-3.5" />
                              部署
                            </>
                          )}
                        </button>
                      </div>
                      {res && (
                        <div
                          className={`mt-2 rounded-md px-2.5 py-1 text-[11px] ${
                            res.ok
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : 'bg-rose-500/15 text-rose-300'
                          }`}
                        >
                          {res.ok ? '✓ ' : '✗ '}
                          {res.msg}
                        </div>
                      )}
                    </div>
                  );
                })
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
