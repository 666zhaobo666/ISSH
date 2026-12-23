import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { AiMode, AiProviderConfig, AiSkill, HostProtocol, SystemMetrics } from '@issh/core';
import type { AppSshTransport } from '../transport';
import { isTauriRuntime } from '../transport/runtime';
import {
  deriveComposeProjectsFromContainers,
  listComposeProjects,
  listContainers,
  listImages,
  listNetworks,
  probeDockerEnv,
  shQuote,
} from '../docker/dockerClient';

export interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
}

export interface TerminalSnapshotContext {
  sessionId: string;
  targetName: string;
  protocol?: HostProtocol;
  hostLabel: string;
  host: string;
  port: number;
  username: string;
  cwd: string;
  osName?: string;
  metrics?: SystemMetrics | null;
  selectedText?: string;
  recentOutput?: string;
}

export const DEFAULT_AI_PROVIDER: AiProviderConfig = {
  id: 'default',
  name: 'DeepSeek / OpenAI 兼容',
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  temperature: 0.2,
};

export const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'ssh_exec',
      description:
        'Execute a non-interactive shell command on a target Linux server and return stdout, stderr, and exitCode. Use non-interactive flags (e.g. apt -y, --no-pager).',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Optional target host name when multiple hosts are selected',
          },
          command: { type: 'string', description: 'Shell command to execute' },
          workdir: { type: 'string', description: 'Optional working directory' },
          timeout_ms: {
            type: 'number',
            description: 'Timeout in ms (default 60000, max 300000 for builds/installs)',
          },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sftp_read',
      description:
        'Read a remote text file with line numbers. Supports optional start_line and end_line (1-based) for large files.',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Optional target host name when multiple hosts are selected',
          },
          path: { type: 'string', description: 'Absolute remote file path' },
          start_line: { type: 'number', description: 'Optional 1-based start line' },
          end_line: { type: 'number', description: 'Optional 1-based end line' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sftp_write',
      description:
        'Create or completely overwrite a remote file (automatically creates parent directories). Prefer sftp_edit for partial edits to existing files.',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Optional target host name when multiple hosts are selected',
          },
          path: { type: 'string', description: 'Absolute remote file path' },
          content: { type: 'string', description: 'Full file content' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sftp_edit',
      description:
        'Replace an exact substring in an existing remote file. old_text must match uniquely in the file.',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Optional target host name when multiple hosts are selected',
          },
          path: { type: 'string', description: 'Absolute remote file path' },
          old_text: { type: 'string', description: 'Exact existing text to replace' },
          new_text: { type: 'string', description: 'Replacement text' },
        },
        required: ['path', 'old_text', 'new_text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sftp_list',
      description: 'List files and directories in a remote path.',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Optional target host name when multiple hosts are selected',
          },
          path: { type: 'string', description: 'Remote directory path' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sftp_grep',
      description: 'Search for a text or regex pattern across files in a remote directory.',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Optional target host name when multiple hosts are selected',
          },
          pattern: { type: 'string', description: 'Search pattern' },
          path: { type: 'string', description: 'Directory to search (default current cwd)' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_tasks',
      description:
        'Update the live step checklist shown above the user composer ONLY for genuinely complex, multi-phase engineering/ops tasks (at least 3 distinct substantive execution phases, e.g. multi-file refactor, service deployment + config + verification, or multi-host rollout). DO NOT call this for simple or small tasks such as Q&A, checking status/logs, running 1-2 commands, or editing a single file. Never pad trivial tasks with filler steps. Always pass the full ordered list of steps.',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            description: 'Ordered list of substantive task steps (minimum 3 steps for complex tasks)',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: 'Short imperative step title (2-8 words)' },
                status: {
                  type: 'string',
                  enum: ['pending', 'in_progress', 'done', 'failed'],
                },
              },
              required: ['title', 'status'],
            },
          },
        },
        required: ['tasks'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'docker_status',
      description: 'Probe Docker installation, daemon running state, permissions, server version, and data-root.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Optional target host name when multiple hosts are selected' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'docker_list',
      description: 'List Docker containers, compose projects (with v1 label fallback), images, or networks.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Optional target host name when multiple hosts are selected' },
          kind: {
            type: 'string',
            enum: ['containers', 'compose', 'images', 'networks'],
            description: 'Resource type to list',
          },
        },
        required: ['kind'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'docker_logs',
      description: 'Fetch recent logs from a Docker container.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Optional target host name when multiple hosts are selected' },
          container: { type: 'string', description: 'Container name or ID' },
          tail: { type: 'number', description: 'Number of lines to tail (default 150, max 500)' },
        },
        required: ['container'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'docker_action',
      description: 'Start, stop, restart, or remove a Docker container.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Optional target host name when multiple hosts are selected' },
          action: { type: 'string', enum: ['start', 'stop', 'restart', 'remove'] },
          container: { type: 'string', description: 'Container name or ID' },
        },
        required: ['action', 'container'],
      },
    },
  },
] as const;

export const PLAN_TOOLS = AGENT_TOOLS.filter((t) =>
  [
    'sftp_read',
    'sftp_list',
    'sftp_grep',
    'sftp_write',
    'docker_status',
    'docker_list',
    'docker_logs',
  ].includes(t.function.name)
);

export function buildSystemPrompt(
  mode: AiMode,
  targets: TerminalSnapshotContext[],
  activeSkills: AiSkill[] = []
): string {
  const envBlock =
    targets.length === 0
      ? 'No active SSH session selected.'
      : targets
          .map((ctx, idx) =>
            [
              `[Target ${idx + 1}: ${ctx.targetName}]`,
              `Protocol: ${(ctx.protocol ?? 'ssh').toUpperCase()}`,
              `Host: ${ctx.username}@${ctx.host}:${ctx.port}`,
              `OS: ${ctx.osName ?? 'Linux'}`,
              `CWD: ${ctx.cwd}`,
              ctx.metrics
                ? `Load: CPU ${ctx.metrics.cpu.usagePercent.toFixed(1)}% (${ctx.metrics.cpu.cores} cores), Mem ${(ctx.metrics.memory.usedBytes / 1024 / 1024 / 1024).toFixed(1)}/${(ctx.metrics.memory.totalBytes / 1024 / 1024 / 1024).toFixed(1)} GB`
                : null,
              ctx.selectedText?.trim()
                ? `Selected Terminal Text:\n\`\`\`\n${ctx.selectedText.slice(0, 6000)}\n\`\`\``
                : ctx.recentOutput?.trim()
                  ? `Recent Terminal Output:\n\`\`\`\n${ctx.recentOutput.slice(-4500)}\n\`\`\``
                  : null,
            ]
              .filter(Boolean)
              .join('\n')
          )
          .join('\n\n');

  const skillsBlock =
    activeSkills.length > 0
      ? `\n\nUser Custom Skills & Operational Rules (MUST FOLLOW):\n${activeSkills
          .map((s) => `### Skill: ${s.name}\n${s.content}`)
          .join('\n\n')}`
      : '';

  if (mode === 'plan') {
    return `You are ISSH Planner, an expert Linux/DevOps & software architecture planning assistant.
You are in PLAN mode:
1. You MAY inspect files and directories on attached SSH hosts using read-only tools (sftp_list, sftp_read, sftp_grep) to understand the current codebase or server state.
2. You MAY write or update a Markdown plan file (e.g. \`plan.md\` or \`*.md\`) using sftp_write when an SSH host is attached and writing a plan file is helpful.
3. You MUST NOT execute shell commands (ssh_exec) or modify any non-Markdown code/config files.
4. Output a clear, structured, actionable step-by-step plan in Chinese (unless the user writes in English):
   - Problem & environment summary (citing inspected files or attached SSH/Telnet/Serial outputs)
   - Numbered implementation / troubleshooting steps with exact commands or config changes in \`\`\`bash blocks
   - Risks, rollback notes, and verification checks.${skillsBlock}

Current Environment Context:
${envBlock}`;
  }

  if (mode === 'autopilot') {
    return `You are ISSH Autopilot, an autonomous Linux DevOps & multi-host software engineering agent operating over SSH/SFTP.
You are in AUTOPILOT mode:
1. Work autonomously through the user's goal across multiple steps (inspect -> edit -> execute -> verify -> fix) without waiting for the user to say "continue".
2. ONLY call \`update_tasks\` for genuinely large, multi-phase tasks (3+ distinct substantive execution stages such as multi-file refactors, full service deployments, or multi-host rollouts). NEVER call \`update_tasks\` for simple or quick tasks (checking status/logs, running 1-2 commands, or editing a single file), and never pad trivial tasks with filler steps.
3. Inspect before modifying: use sftp_list, sftp_read, or sftp_grep first. Prefer sftp_edit for existing files and sftp_write for new files.
4. For ssh_exec, ALWAYS use non-interactive flags (e.g., -y, --no-pager, DEBIAN_FRONTEND=noninteractive) and never run interactive TUI tools like vim, nano, or top.
5. Multi-host collaboration: ALWAYS specify the \`target\` argument when multiple targets are attached.
6. After making changes, verify with tests, syntax checks, or builds via ssh_exec. If a tool call is denied, adapt your approach or summarize clearly.
7. When the task is fully complete, give a concise final summary in Chinese.${skillsBlock}

Current Environment Context:
${envBlock}`;
  }

  return `You are ISSH Copilot, a concise, expert Linux/DevOps & multi-host software engineering assistant.
You are in INTERACTIVE mode:
1. Answer questions clearly in Chinese (unless the user writes in English). When no host is attached or no tool is needed, reply directly and put runnable shell commands in \`\`\`bash blocks.
2. When SSH hosts are attached and the task requires inspecting or modifying files/services, use the available tools step by step: inspect first (sftp_list, sftp_read, sftp_grep), prefer sftp_edit for modifying existing files and sftp_write for new files.
3. ONLY call \`update_tasks\` for genuinely complex, multi-phase tasks (3+ distinct substantive stages). Skip \`update_tasks\` completely for simple questions, single-command checks, log/container lookups, or single-file edits.
4. For ssh_exec, ALWAYS use non-interactive flags (e.g., -y, --no-pager, DEBIAN_FRONTEND=noninteractive) and never run interactive TUI tools like vim, nano, or top.
5. Multi-host collaboration: ALWAYS specify the \`target\` argument when multiple targets are attached.
6. Reply concisely in Chinese with a clear summary of findings, changes, and verification.${skillsBlock}

Current Environment Context:
${envBlock}`;
}

export async function fetchProviderModels(
  provider: Pick<AiProviderConfig, 'baseUrl' | 'apiKey'>
): Promise<string[]> {
  const base = provider.baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  const url = `${base}/models`;

  const headers: Record<string, string> = {};
  if (provider.apiKey.trim()) {
    headers.Authorization = `Bearer ${provider.apiKey.trim()}`;
  }

  const res = await fetch(url, { method: 'GET', headers });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${res.statusText}`);
  }
  const json = (await res.json()) as {
    data?: Array<{ id?: string }>;
    models?: Array<{ id?: string; name?: string }>;
  };

  const rawList = json.data
    ? json.data.map((m) => m.id).filter(Boolean)
    : json.models
      ? json.models.map((m) => m.id ?? m.name).filter(Boolean)
      : [];

  return Array.from(new Set(rawList as string[])).sort();
}

export async function testModelLatency(
  provider: Pick<AiProviderConfig, 'baseUrl' | 'apiKey'>,
  model: string
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const base = provider.baseUrl.replace(/\/+$/, '');
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const start = performance.now();

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(provider.apiKey.trim()
          ? { Authorization: `Bearer ${provider.apiKey.trim()}` }
          : {}),
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      }),
    });
    const latencyMs = Math.round(performance.now() - start);
    if (!res.ok) {
      const txt = await res.text().catch(() => res.statusText);
      return { ok: false, latencyMs, error: `HTTP ${res.status}: ${txt.slice(0, 120)}` };
    }
    return { ok: true, latencyMs };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - start);
    return {
      ok: false,
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function truncateOutput(text: string, maxChars = 12000): string {
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.6));
  const tail = text.slice(-Math.floor(maxChars * 0.35));
  return `${head}\n\n... [已省略 ${text.length - head.length - tail.length} 字符] ...\n\n${tail}`;
}

export async function streamChatCompletion(
  provider: AiProviderConfig,
  messages: OpenAiMessage[],
  options: {
    tools?: readonly unknown[];
    signal?: AbortSignal;
    onDeltaText?: (delta: string) => void;
  }
): Promise<{ content: string; toolCalls: OpenAiToolCall[] }> {
  const base = provider.baseUrl.replace(/\/+$/, '');
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;

  const body: Record<string, unknown> = {
    model: provider.model,
    messages,
    temperature: provider.temperature ?? 0.2,
    stream: true,
  };
  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${provider.apiKey}`,
    },
    body: JSON.stringify(body),
    signal: options.signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`AI API 错误 (${res.status}): ${errText.slice(0, 300)}`);
  }

  const reader = res.body?.getReader();
  if (!reader) {
    throw new Error('AI API 未返回流式响应');
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  const toolCallsMap = new Map<number, OpenAiToolCall>();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;

      try {
        const json = JSON.parse(data) as {
          choices?: Array<{
            delta?: {
              content?: string;
              tool_calls?: Array<{
                index: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
        };
        const delta = json.choices?.[0]?.delta;
        if (!delta) continue;

        if (delta.content) {
          content += delta.content;
          options.onDeltaText?.(delta.content);
        }

        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            let entry = toolCallsMap.get(tc.index);
            if (!entry) {
              entry = {
                id: tc.id ?? `call_${tc.index}_${Date.now()}`,
                type: 'function',
                function: { name: '', arguments: '' },
              };
              toolCallsMap.set(tc.index, entry);
            }
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.function.name += tc.function.name;
            if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
          }
        }
      } catch {
        // Ignore partial or non-JSON SSE lines
      }
    }
  }

  return {
    content,
    toolCalls: Array.from(toolCallsMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v),
  };
}

export async function executeAgentTool(
  transport: AppSshTransport,
  sessionId: string,
  cwd: string,
  name: string,
  args: Record<string, unknown>
): Promise<string> {
  if (name === 'ssh_exec') {
    const command = String(args.command ?? '');
    const workdir = typeof args.workdir === 'string' ? args.workdir : cwd;
    const timeoutMs = Math.min(
      Math.max(Number(args.timeout_ms) || 60_000, 3_000),
      300_000
    );
    const res = await transport.exec(sessionId, command, {
      timeoutMs,
      cwd: workdir && workdir !== '~' ? workdir : undefined,
    });
    return truncateOutput(
      JSON.stringify({
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        stdout: res.stdout,
        stderr: res.stderr,
      })
    );
  }

  if (name === 'sftp_list') {
    const path = String(args.path ?? cwd ?? '~');
    const entries = await transport.sftpList(sessionId, path);
    const lines = entries.slice(0, 200).map((e) => {
      const tag = e.type === 'directory' ? '[DIR]' : '[FILE]';
      return `${tag} ${e.name} (${e.size}B)`;
    });
    return truncateOutput(lines.join('\n') || '(空目录)');
  }

  if (name === 'sftp_read') {
    const path = String(args.path ?? '');
    const res = await transport.sftpRead(sessionId, path);
    if (res.text === null) {
      return `Binary file (${res.bytes.length} bytes), cannot read as text.`;
    }
    const allLines = res.text.split('\n');
    const start = Math.max(1, Number(args.start_line) || 1);
    const end = Math.min(allLines.length, Number(args.end_line) || allLines.length);
    const numbered = allLines
      .slice(start - 1, end)
      .map((line, i) => `${start + i} | ${line}`)
      .join('\n');
    return truncateOutput(
      `File: ${path} (lines ${start}-${end} of ${allLines.length})\n${numbered}`
    );
  }

  if (name === 'sftp_write') {
    const path = String(args.path ?? '');
    const content = String(args.content ?? '');
    const parent = path.replace(/\/[^/]+$/, '');
    if (parent && parent.startsWith('/')) {
      await transport.exec(sessionId, `mkdir -p '${parent.replace(/'/g, "'\\''")}'`);
    }
    await transport.sftpWrite(sessionId, path, content);
    return `Successfully wrote ${content.length} chars to ${path}`;
  }

  if (name === 'sftp_edit') {
    const path = String(args.path ?? '');
    const oldText = String(args.old_text ?? '');
    const newText = String(args.new_text ?? '');
    const res = await transport.sftpRead(sessionId, path);
    if (res.text === null) {
      throw new Error(`Cannot edit binary file: ${path}`);
    }
    const firstIdx = res.text.indexOf(oldText);
    if (firstIdx === -1) {
      throw new Error(`old_text not found in ${path}`);
    }
    if (res.text.indexOf(oldText, firstIdx + 1) !== -1) {
      throw new Error(`old_text matched multiple locations in ${path}; please provide more context`);
    }
    const updated =
      res.text.slice(0, firstIdx) +
      newText +
      res.text.slice(firstIdx + oldText.length);
    await transport.sftpWrite(sessionId, path, updated, {
      permissions: res.permissions,
    });
    return `Successfully edited ${path}`;
  }

  if (name === 'sftp_grep') {
    const pattern = String(args.pattern ?? '');
    const searchPath = String(args.path ?? cwd ?? '.');
    const qPat = `'${pattern.replace(/'/g, "'\\''")}'`;
    const qPath = `'${searchPath.replace(/'/g, "'\\''")}'`;
    const cmd = `if command -v rg >/dev/null 2>&1; then rg -n --max-count 50 ${qPat} ${qPath}; else grep -rn --exclude-dir=node_modules --exclude-dir=.git ${qPat} ${qPath} | head -n 80; fi`;
    const res = await transport.exec(sessionId, cmd, { timeoutMs: 15_000 });
    return truncateOutput(res.stdout || '(无匹配结果)');
  }

  throw new Error(`Unknown tool: ${name}`);
}

export interface FileDiffLine {
  kind: 'context' | 'add' | 'del';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface FileDiffPayload {
  path: string;
  isNewFile?: boolean;
  hunkHeader?: string;
  added: number;
  removed: number;
  lines: FileDiffLine[];
  truncated?: boolean;
  /** Original file content before edit (null if newly created), used for one-click Revert */
  revertBeforeText?: string | null;
  revertSessionId?: string;
  revertPermissions?: number;
  reverted?: boolean;
}

const MAX_DIFF_LINES = 220;

/**
 * Computes a compact, dependency-free line diff between beforeText and afterText
 * with line numbers and hunk header for rendering Review Changes views.
 */
export function computeFileDiff(
  path: string,
  beforeText: string | null,
  afterText: string
): FileDiffPayload {
  if (beforeText === null) {
    const rawLines = afterText.split('\n');
    const lines: FileDiffLine[] = rawLines.slice(0, MAX_DIFF_LINES).map((text, idx) => ({
      kind: 'add',
      text,
      newLine: idx + 1,
    }));
    return {
      path,
      isNewFile: true,
      hunkHeader: `@@ -0,0 +1,${rawLines.length} @@`,
      added: rawLines.length,
      removed: 0,
      lines,
      truncated: rawLines.length > MAX_DIFF_LINES,
    };
  }

  const a = beforeText.split('\n');
  const b = afterText.split('\n');

  // Trim common prefix and suffix to keep LCS fast on large files
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  if (aMid.length === 0 && bMid.length === 0) {
    return { path, added: 0, removed: 0, lines: [] };
  }

  const ctxStartOld = Math.max(0, prefix - 3);
  const ctxEndOld = Math.min(a.length, a.length - suffix + 3);
  const ctxEndNew = Math.min(b.length, b.length - suffix + 3);
  const hunkHeader = `@@ -${ctxStartOld + 1},${Math.max(0, ctxEndOld - ctxStartOld)} +${ctxStartOld + 1},${Math.max(0, ctxEndNew - ctxStartOld)} @@`;

  const diffMid: FileDiffLine[] = [];
  if (aMid.length * bMid.length <= 250_000) {
    const m = aMid.length;
    const n = bMid.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i][j] =
          aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    let oldNo = prefix + 1;
    let newNo = prefix + 1;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        diffMid.push({ kind: 'context', text: aMid[i], oldLine: oldNo, newLine: newNo });
        i += 1;
        j += 1;
        oldNo += 1;
        newNo += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        diffMid.push({ kind: 'del', text: aMid[i], oldLine: oldNo });
        i += 1;
        oldNo += 1;
      } else {
        diffMid.push({ kind: 'add', text: bMid[j], newLine: newNo });
        j += 1;
        newNo += 1;
      }
    }
    while (i < m) {
      diffMid.push({ kind: 'del', text: aMid[i], oldLine: oldNo });
      i += 1;
      oldNo += 1;
    }
    while (j < n) {
      diffMid.push({ kind: 'add', text: bMid[j], newLine: newNo });
      j += 1;
      newNo += 1;
    }
  } else {
    aMid.forEach((line, idx) => diffMid.push({ kind: 'del', text: line, oldLine: prefix + idx + 1 }));
    bMid.forEach((line, idx) => diffMid.push({ kind: 'add', text: line, newLine: prefix + idx + 1 }));
  }

  const beforeCtx = a.slice(ctxStartOld, prefix).map<FileDiffLine>((text, idx) => ({
    kind: 'context',
    text,
    oldLine: ctxStartOld + idx + 1,
    newLine: ctxStartOld + idx + 1,
  }));
  const afterCtx = b
    .slice(b.length - suffix, ctxEndNew)
    .map<FileDiffLine>((text, idx) => ({
      kind: 'context',
      text,
      oldLine: a.length - suffix + idx + 1,
      newLine: b.length - suffix + idx + 1,
    }));

  const combined = [...beforeCtx, ...diffMid, ...afterCtx];
  let added = 0;
  let removed = 0;
  for (const l of diffMid) {
    if (l.kind === 'add') added += 1;
    if (l.kind === 'del') removed += 1;
  }

  return {
    path,
    hunkHeader,
    added,
    removed,
    lines: combined.slice(0, MAX_DIFF_LINES),
    truncated: combined.length > MAX_DIFF_LINES,
  };
}

export async function executeAgentToolWithDiff(
  transport: AppSshTransport,
  sessionId: string,
  cwd: string,
  name: string,
  args: Record<string, unknown>,
  options?: {
    signal?: AbortSignal;
    onStreamChunk?: (chunk: string, isStderr: boolean) => void;
    sudoPassword?: string;
  }
): Promise<{ output: string; diff?: FileDiffPayload }> {
  if (name === 'ssh_exec' && options?.onStreamChunk && isTauriRuntime()) {
    const command = String(args.command ?? '');
    const workdir = typeof args.workdir === 'string' ? args.workdir : cwd;
    const prefix =
      workdir && workdir !== '~'
        ? `cd '${workdir.replace(/'/g, "'\\''")}' && `
        : '';
    const fullCmd = `${prefix}${command}`;
    const streamId = `ai-exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let stdout = '';
    let stderr = '';
    let exitCode: number | null = null;
    let streamError: string | null = null;

    let unlistenData: (() => void) | null = null;
    let unlistenDone: (() => void) | null = null;
    let doneResolve: (() => void) | null = null;
    const donePromise = new Promise<void>((resolve) => {
      doneResolve = resolve;
    });

    const onAbort = () => {
      streamError = 'Aborted by user';
      doneResolve?.();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      unlistenData = await listen<{
        streamId: string;
        chunk: string;
        isStderr: boolean;
      }>('ssh-exec-stream-data', (ev) => {
        if (ev.payload.streamId !== streamId) return;
        if (ev.payload.isStderr) stderr += ev.payload.chunk;
        else stdout += ev.payload.chunk;
        options.onStreamChunk?.(ev.payload.chunk, ev.payload.isStderr);
      });
      unlistenDone = await listen<{
        streamId: string;
        exitCode: number | null;
        error: string | null;
      }>('ssh-exec-stream-done', (ev) => {
        if (ev.payload.streamId !== streamId) return;
        exitCode = ev.payload.exitCode;
        streamError = ev.payload.error;
        doneResolve?.();
      });

      void invoke('ssh_exec_stream', {
        sessionId,
        streamId,
        command: fullCmd,
      }).catch((err) => {
        streamError = err instanceof Error ? err.message : String(err);
        doneResolve?.();
      });

      await donePromise;
      return {
        output: truncateOutput(
          JSON.stringify({
            exitCode,
            error: streamError || undefined,
            stdout,
            stderr,
          })
        ),
      };
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      unlistenData?.();
      unlistenDone?.();
    }
  }

  if (name === 'docker_status') {
    const env = await probeDockerEnv(transport, sessionId, options?.sudoPassword);
    return { output: JSON.stringify(env, null, 2) };
  }

  if (name === 'docker_list') {
    const kind = String(args.kind ?? 'containers');
    const env = await probeDockerEnv(transport, sessionId, options?.sudoPassword);
    if (!env.installed) return { output: 'Docker is not installed on target host.' };
    if (!env.hasPermission) {
      return {
        output: `Insufficient Docker permission (${env.error || 'permission denied'}).`,
      };
    }
    if (kind === 'containers') {
      const list = await listContainers(transport, sessionId, env.cmdPrefix, true);
      return { output: truncateOutput(JSON.stringify(list, null, 2)) };
    }
    if (kind === 'compose') {
      const [rawContainers, rawProjects] = await Promise.all([
        listContainers(transport, sessionId, env.cmdPrefix, false),
        listComposeProjects(transport, sessionId, env.cmdPrefix),
      ]);
      const projects =
        rawProjects.length > 0
          ? rawProjects
          : deriveComposeProjectsFromContainers(rawContainers);
      return { output: truncateOutput(JSON.stringify(projects, null, 2)) };
    }
    if (kind === 'images') {
      const containers = await listContainers(transport, sessionId, env.cmdPrefix, false);
      const images = await listImages(transport, sessionId, env.cmdPrefix, containers);
      return { output: truncateOutput(JSON.stringify(images, null, 2)) };
    }
    if (kind === 'networks') {
      const networks = await listNetworks(transport, sessionId, env.cmdPrefix);
      return { output: truncateOutput(JSON.stringify(networks, null, 2)) };
    }
    return { output: `Unknown docker_list kind: ${kind}` };
  }

  if (name === 'docker_logs') {
    const container = String(args.container ?? '').trim();
    const tail = Math.min(Math.max(Number(args.tail) || 150, 10), 500);
    const env = await probeDockerEnv(transport, sessionId, options?.sudoPassword);
    if (!env.installed || !env.hasPermission) {
      return { output: `Cannot read Docker logs (${env.error || 'unavailable'}).` };
    }
    const res = await transport.exec(
      sessionId,
      `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"; ${env.cmdPrefix} logs --tail ${tail} ${shQuote(container)} 2>&1`,
      { timeoutMs: 15_000 }
    );
    return { output: truncateOutput(res.stdout || res.stderr || '(无日志输出)') };
  }

  if (name === 'docker_action') {
    const action = String(args.action ?? '').trim();
    const container = String(args.container ?? '').trim();
    const env = await probeDockerEnv(transport, sessionId, options?.sudoPassword);
    if (!env.installed || !env.hasPermission) {
      return { output: `Cannot run docker action (${env.error || 'unavailable'}).` };
    }
    const subCmd =
      action === 'remove'
        ? `rm -f ${shQuote(container)}`
        : action === 'start' || action === 'stop' || action === 'restart'
          ? `${action} ${shQuote(container)}`
          : '';
    if (!subCmd) return { output: `Unsupported docker action: ${action}` };
    const res = await transport.exec(
      sessionId,
      `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"; ${env.cmdPrefix} ${subCmd} 2>&1`,
      { timeoutMs: 25_000 }
    );
    return {
      output: truncateOutput(
        JSON.stringify({ exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr })
      ),
    };
  }

  if (name === 'sftp_write') {
    const path = String(args.path ?? '');
    const content = String(args.content ?? '');
    let beforeText: string | null = null;
    let beforePermissions: number | undefined;
    try {
      const existing = await transport.sftpRead(sessionId, path);
      if (existing.text !== null) {
        beforeText = existing.text;
        beforePermissions = existing.permissions;
      }
    } catch {
      beforeText = null;
    }
    const parent = path.replace(/\/[^/]+$/, '');
    if (parent && parent.startsWith('/')) {
      await transport.exec(sessionId, `mkdir -p '${parent.replace(/'/g, "'\\''")}'`);
    }
    await transport.sftpWrite(sessionId, path, content);
    const diff = computeFileDiff(path, beforeText, content);
    if (beforeText === null || beforeText.length <= 300_000) {
      diff.revertBeforeText = beforeText;
      diff.revertSessionId = sessionId;
      diff.revertPermissions = beforePermissions;
    }
    return {
      output: `Successfully wrote ${content.length} chars to ${path}`,
      diff,
    };
  }

  if (name === 'sftp_edit') {
    const path = String(args.path ?? '');
    const oldText = String(args.old_text ?? '');
    const newText = String(args.new_text ?? '');
    const res = await transport.sftpRead(sessionId, path);
    if (res.text === null) {
      throw new Error(`Cannot edit binary file: ${path}`);
    }
    const firstIdx = res.text.indexOf(oldText);
    if (firstIdx === -1) {
      throw new Error(`old_text not found in ${path}`);
    }
    if (res.text.indexOf(oldText, firstIdx + 1) !== -1) {
      throw new Error(`old_text matched multiple locations in ${path}; please provide more context`);
    }
    const updated =
      res.text.slice(0, firstIdx) +
      newText +
      res.text.slice(firstIdx + oldText.length);
    await transport.sftpWrite(sessionId, path, updated, {
      permissions: res.permissions,
    });
    const diff = computeFileDiff(path, res.text, updated);
    if (res.text.length <= 300_000) {
      diff.revertBeforeText = res.text;
      diff.revertSessionId = sessionId;
      diff.revertPermissions = res.permissions;
    }
    return {
      output: `Successfully edited ${path}`,
      diff,
    };
  }

  const output = await executeAgentTool(transport, sessionId, cwd, name, args);
  return { output };
}

/**
 * Restores a remote file back to its state before an AI edit, or deletes it if newly created.
 */
export async function revertFileDiff(
  transport: AppSshTransport,
  fallbackSessionId: string | null,
  diff: FileDiffPayload
): Promise<{ ok: boolean; message: string }> {
  const sid = diff.revertSessionId || fallbackSessionId;
  if (!sid) return { ok: false, message: 'No active SSH session to revert.' };
  if (diff.revertBeforeText === undefined) {
    return { ok: false, message: 'Original content unavailable for revert.' };
  }
  if (diff.revertBeforeText === null) {
    const res = await transport.exec(sid, `rm -f ${shQuote(diff.path)}`, { timeoutMs: 10_000 });
    return res.exitCode === 0
      ? { ok: true, message: `已删除新建文件 ${diff.path}` }
      : { ok: false, message: res.stderr || '删除新建文件失败' };
  }
  await transport.sftpWrite(sid, diff.path, diff.revertBeforeText, {
    permissions: diff.revertPermissions,
  });
  return { ok: true, message: `已回滚 ${diff.path}` };
}

/**
 * Automatically compacts/folds older tool outputs and oversized history when
 * total message size grows large. Zero manual action required.
 */
export function compactMessagesAutomatically(
  messages: OpenAiMessage[],
  maxTotalChars = 48_000
): OpenAiMessage[] {
  const totalChars = messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
  if (totalChars <= maxTotalChars) return messages;

  const keepRecentCount = 8;
  const cutoff = Math.max(1, messages.length - keepRecentCount);

  return messages.map((m, idx) => {
    if (idx === 0 || idx >= cutoff) return m;
    const content = m.content ?? '';
    if (m.role === 'tool' && content.length > 420) {
      const head = content.slice(0, 200).trim();
      const tail = content.slice(-120).trim();
      return {
        ...m,
        content: `[自动折叠历史工具输出: ${content.length} 字符]\n${head}\n...\n${tail}`,
      };
    }
    if (m.role === 'assistant' && content.length > 1800) {
      return {
        ...m,
        content: `[自动折叠长回复: ${content.length} 字符]\n${content.slice(0, 800)}...\n${content.slice(-300)}`,
      };
    }
    return m;
  });
}

/**
 * Calls a separate reviewer model (Assisted permissions mode) to judge whether
 * a tool invocation is clearly safe to auto-approve. Fails closed to "ask".
 */
export async function reviewToolCallWithModel(
  provider: AiProviderConfig,
  request: {
    toolName: string;
    targetName: string;
    args: Record<string, unknown>;
    userGoal?: string;
    customInstructions?: string;
  },
  signal?: AbortSignal
): Promise<{ decision: 'allow' | 'ask'; reason?: string }> {
  const base = provider.baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  const url = `${base}/chat/completions`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (provider.apiKey.trim()) {
    headers.Authorization = `Bearer ${provider.apiKey.trim()}`;
  }

  const systemPrompt = [
    'You are a strict security reviewer for an SSH/DevOps AI agent.',
    'Decide whether the requested tool call is clearly safe to auto-approve without human confirmation.',
    'Approve ("allow") only clearly safe, reversible, read-only, build, test, or ordinary scoped edits matching the user goal.',
    'Require review ("ask") for destructive commands, deletions, permission/firewall/user/sudo changes, service stops/restarts, production deploys, force pushes, external uploads, or anything ambiguous.',
    request.customInstructions?.trim()
      ? `\nUser Custom Reviewer Instructions (take precedence):\n${request.customInstructions.trim()}`
      : '',
    'Reply ONLY with compact JSON: {"decision":"allow"|"ask","reason":"short Chinese reason"}',
  ]
    .filter(Boolean)
    .join('\n');

  const userPayload = JSON.stringify({
    target: request.targetName,
    tool: request.toolName,
    args: request.args,
    userGoal: (request.userGoal ?? '').slice(0, 600),
  });

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 12_000);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: provider.model,
        temperature: 0,
        max_tokens: 180,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPayload },
        ],
      }),
    });
    if (!resp.ok) {
      return { decision: 'ask', reason: `审核模型响应异常 (HTTP ${resp.status})` };
    }
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawText = (data.choices?.[0]?.message?.content ?? '').trim();
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return { decision: 'ask', reason: '审核模型返回格式异常，已转人工确认' };
    }
    const parsed = JSON.parse(jsonMatch[0]) as { decision?: string; reason?: string };
    if (parsed.decision === 'allow') {
      return { decision: 'allow', reason: parsed.reason };
    }
    return {
      decision: 'ask',
      reason: parsed.reason || '审核模型建议人工确认',
    };
  } catch (err) {
    if ((err as Error).name === 'AbortError' && signal?.aborted) {
      throw err;
    }
    return { decision: 'ask', reason: '审核模型调用超时或失败，已转人工确认' };
  } finally {
    window.clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Generates a short, clean conversation title using an OpenAI-compatible model.
 * Returns null on failure/timeout so callers keep the fallback truncated title.
 */
export async function generateThreadTitle(
  provider: AiProviderConfig,
  userText: string,
  assistantText?: string
): Promise<string | null> {
  const cleanUser = userText.trim().slice(0, 600);
  if (!cleanUser) return null;
  const cleanAssistant = (assistantText ?? '').trim().slice(0, 500);

  const base = provider.baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  const url = `${base}/chat/completions`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (provider.apiKey.trim()) {
    headers.Authorization = `Bearer ${provider.apiKey.trim()}`;
  }

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 10_000);

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: provider.model,
        temperature: 0.2,
        max_tokens: 40,
        messages: [
          {
            role: 'system',
            content:
              'Generate a concise conversation title summarizing the user request. Match the user language (Chinese 4-12 chars, or English 3-6 words). Output ONLY the title with no quotes, markdown, numbering, or trailing punctuation.',
          },
          {
            role: 'user',
            content: cleanAssistant
              ? `User: ${cleanUser}\n\nAssistant: ${cleanAssistant}`
              : cleanUser,
          },
        ],
      }),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const raw = (data.choices?.[0]?.message?.content ?? '').trim();
    const cleaned = raw
      .split('\n')[0]
      .replace(/^["'“”‘’「」『』《》#*\-\s]+/, '')
      .replace(/["'“”‘’「」『』《》。，、.,!！?？:：\s]+$/, '')
      .trim()
      .slice(0, 32);
    return cleaned || null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timeoutId);
  }
}
