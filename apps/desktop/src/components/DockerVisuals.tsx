import { useEffect, useId, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Box, Check, Download, Loader2, Search, X } from 'lucide-react';
import type { AppSshTransport } from '../transport';
import { fetchDockerImageTags } from '../docker/dockerClient';
import { useI18n } from '../i18n';

interface BrandStyle {
  match: RegExp;
  label: string;
  bg: string;
  fg: string;
}

const DOCKER_BRANDS: BrandStyle[] = [
  { match: /nginx|openresty/i, label: 'N', bg: 'bg-emerald-500/20', fg: 'text-emerald-400' },
  { match: /redis/i, label: 'R', bg: 'bg-rose-500/20', fg: 'text-rose-400' },
  { match: /postgres|pgvector/i, label: 'PG', bg: 'bg-sky-500/20', fg: 'text-sky-400' },
  { match: /mysql|mariadb/i, label: 'SQL', bg: 'bg-blue-500/20', fg: 'text-blue-400' },
  { match: /mongo/i, label: 'M', bg: 'bg-green-500/20', fg: 'text-green-400' },
  { match: /halo/i, label: 'H', bg: 'bg-blue-600/25', fg: 'text-blue-400' },
  { match: /ubuntu/i, label: 'U', bg: 'bg-orange-500/20', fg: 'text-orange-400' },
  { match: /debian/i, label: 'D', bg: 'bg-rose-600/20', fg: 'text-rose-400' },
  { match: /alpine/i, label: 'A', bg: 'bg-sky-600/20', fg: 'text-sky-300' },
  { match: /python/i, label: 'Py', bg: 'bg-amber-500/20', fg: 'text-amber-400' },
  { match: /node/i, label: 'JS', bg: 'bg-lime-500/20', fg: 'text-lime-400' },
  { match: /php/i, label: 'PHP', bg: 'bg-indigo-500/20', fg: 'text-indigo-400' },
  { match: /memcached/i, label: 'MC', bg: 'bg-slate-500/25', fg: 'text-slate-200' },
  { match: /busybox/i, label: 'BB', bg: 'bg-amber-600/20', fg: 'text-amber-300' },
  { match: /ollama|open-?webui|codex/i, label: 'AI', bg: 'bg-violet-500/20', fg: 'text-violet-400' },
  { match: /portainer|traefik|caddy/i, label: 'GW', bg: 'bg-cyan-500/20', fg: 'text-cyan-400' },
  { match: /grafana|prometheus/i, label: 'MON', bg: 'bg-orange-500/20', fg: 'text-orange-400' },
  { match: /3x-?ui|xray|v2ray/i, label: 'NET', bg: 'bg-teal-500/20', fg: 'text-teal-400' },
  { match: /jellyfin|plex|emby/i, label: 'TV', bg: 'bg-purple-500/20', fg: 'text-purple-400' },
  { match: /nextcloud|minio|alist/i, label: 'NAS', bg: 'bg-sky-500/20', fg: 'text-sky-300' },
  { match: /gitea|gitlab/i, label: 'GIT', bg: 'bg-orange-500/20', fg: 'text-orange-400' },
];

export function DockerAppIcon({
  name,
  image,
  logoUrl,
  statusDot,
}: {
  name: string;
  image?: string;
  logoUrl?: string;
  statusDot?: 'running' | 'stopped' | 'error' | 'inUse' | 'unused';
}) {
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => {
    setImgFailed(false);
  }, [logoUrl]);
  const key = `${image ?? ''} ${name}`;
  const brand = useMemo(() => DOCKER_BRANDS.find((b) => b.match.test(key)), [key]);

  const dotCls =
    statusDot === 'running'
      ? 'bg-emerald-500'
      : statusDot === 'error'
        ? 'bg-rose-500'
        : statusDot === 'inUse'
          ? 'bg-sky-500'
          : statusDot === 'stopped' || statusDot === 'unused'
            ? 'bg-slate-400'
            : null;

  return (
    <div className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-white/[0.04]">
      {logoUrl && !imgFailed ? (
        <img
          src={logoUrl}
          alt={name}
          onError={() => setImgFailed(true)}
          className="h-7 w-7 rounded-lg object-contain"
        />
      ) : brand ? (
        <div
          className={`flex h-full w-full items-center justify-center rounded-xl font-mono text-[11px] font-bold ${brand.bg} ${brand.fg}`}
        >
          {brand.label}
        </div>
      ) : (
        <Box className="h-4 w-4 text-sky-400" />
      )}
      {dotCls && (
        <span
          className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[#0e1420] ${dotCls}`}
        />
      )}
    </div>
  );
}

/** Smooth SVG area curve chart matching fnOS Docker Monitor style */
export function DockerSmoothChart({
  title,
  series,
  maxY,
  unit = '',
  height = 128,
}: {
  title: string;
  series: Array<{ label: string; color: string; data: number[]; currentLabel?: string }>;
  maxY?: number;
  unit?: string;
  height?: number;
}) {
  const gradPrefix = useId().replace(/:/g, '');
  const pointsCount = 30;
  const computedMax = useMemo(() => {
    if (maxY !== undefined) return maxY;
    let peak = 1;
    for (const s of series) {
      for (const v of s.data) {
        if (v > peak) peak = v;
      }
    }
    return Math.ceil(peak * 1.25 * 10) / 10;
  }, [series, maxY]);

  const ticks = [computedMax, computedMax * 0.75, computedMax * 0.5, computedMax * 0.25, 0];
  const padLeft = 36;
  const padRight = 8;
  const padTop = 8;
  const padBottom = 10;
  const viewW = 420;
  const viewH = height;
  const plotW = viewW - padLeft - padRight;
  const plotH = viewH - padTop - padBottom;

  const buildPath = (raw: number[]) => {
    const padded = Array.from({ length: pointsCount }, (_, idx) => {
      const srcIdx = raw.length - pointsCount + idx;
      return srcIdx >= 0 ? Math.max(0, raw[srcIdx]) : 0;
    });
    const coords = padded.map((v, i) => {
      const x = padLeft + (i / (pointsCount - 1)) * plotW;
      const y = padTop + plotH - (Math.min(v, computedMax) / (computedMax || 1)) * plotH;
      return { x, y };
    });
    if (coords.length === 0) return { line: '', area: '' };
    let line = `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
    for (let i = 1; i < coords.length; i += 1) {
      const prev = coords[i - 1];
      const cur = coords[i];
      const cx = ((prev.x + cur.x) / 2).toFixed(1);
      line += ` C ${cx} ${prev.y.toFixed(1)}, ${cx} ${cur.y.toFixed(1)}, ${cur.x.toFixed(1)} ${cur.y.toFixed(1)}`;
    }
    const baseY = (padTop + plotH).toFixed(1);
    const area = `${line} L ${coords[coords.length - 1].x.toFixed(1)} ${baseY} L ${coords[0].x.toFixed(1)} ${baseY} Z`;
    return { line, area };
  };

  return (
    <div>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <span className="font-medium text-slate-300">
          {title}
          {unit ? <span className="ml-1 text-slate-500">{unit}</span> : null}
        </span>
        <div className="flex items-center gap-3 font-mono text-[11px]">
          {series.map((s) => (
            <span key={s.label} className="inline-flex items-center gap-1.5 text-slate-300">
              <span
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: s.color }}
              />
              <span>
                {s.label}: {s.currentLabel ?? `${(s.data[s.data.length - 1] ?? 0).toFixed(1)}${unit}`}
              </span>
            </span>
          ))}
        </div>
      </div>
      <div className="overflow-hidden rounded-xl border border-white/10 bg-[#090d14]/70 px-1 py-1.5">
        <svg viewBox={`0 0 ${viewW} ${viewH}`} className="h-full w-full" preserveAspectRatio="none">
          <defs>
            {series.map((s, idx) => (
              <linearGradient
                key={idx}
                id={`${gradPrefix}-g-${idx}`}
                x1="0"
                y1="0"
                x2="0"
                y2="1"
              >
                <stop offset="0%" stopColor={s.color} stopOpacity="0.28" />
                <stop offset="100%" stopColor={s.color} stopOpacity="0.02" />
              </linearGradient>
            ))}
          </defs>
          {ticks.map((tk, idx) => {
            const y = padTop + (idx / (ticks.length - 1)) * plotH;
            const label =
              maxY !== undefined
                ? String(Math.round(tk))
                : tk === 0
                  ? '0'
                  : tk >= 10
                    ? tk.toFixed(0)
                    : tk.toFixed(1);
            return (
              <g key={idx}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={viewW - padRight}
                  y2={y}
                  stroke="currentColor"
                  strokeOpacity="0.1"
                  strokeWidth="1"
                />
                <text
                  x={padLeft - 5}
                  y={y + 3}
                  textAnchor="end"
                  fill="currentColor"
                  fillOpacity="0.45"
                  fontSize="9"
                  fontFamily="monospace"
                >
                  {label}
                </text>
              </g>
            );
          })}
          {series.map((s, idx) => {
            const { line, area } = buildPath(s.data);
            return (
              <g key={idx}>
                <path d={area} fill={`url(#${gradPrefix}-g-${idx})`} />
                <path
                  d={line}
                  fill="none"
                  stroke={s.color}
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

/** fnOS-style Tag Picker Modal when clicking Pull on a Registry image */
export function DockerTagPickerModal({
  open,
  imageName,
  sessionId,
  transport,
  onClose,
  onConfirmPull,
}: {
  open: boolean;
  imageName: string;
  sessionId: string;
  transport: AppSshTransport;
  onClose: () => void;
  onConfirmPull: (fullImageRef: string) => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [tags, setTags] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedTag, setSelectedTag] = useState('latest');
  const [filter, setFilter] = useState('');

  useEffect(() => {
    if (!open || !imageName || !sessionId) return;
    let cancelled = false;
    setLoading(true);
    setFilter('');
    setTags([]);
    void fetchDockerImageTags(transport, sessionId, imageName)
      .then((list) => {
        if (cancelled) return;
        setTags(list);
        if (list.includes('latest')) {
          setSelectedTag('latest');
        } else if (list.length > 0) {
          setSelectedTag(list[0]);
        } else {
          setSelectedTag('latest');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, imageName, sessionId, transport]);

  if (!open || typeof document === 'undefined') return null;

  const filteredTags = tags.filter((t) =>
    !filter.trim() ? true : t.toLowerCase().includes(filter.trim().toLowerCase())
  );

  return createPortal(
    <div
      onClick={onClose}
      className="fixed inset-0 z-[130] flex items-end justify-center bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="jelly-modal-enter flex max-h-[82dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-white/15 bg-[#111827] pb-[env(safe-area-inset-bottom)] text-xs text-slate-200 shadow-2xl sm:max-w-md sm:rounded-2xl sm:border sm:pb-0"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-3">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-white">
              {isEn ? 'Select Tag' : '选择标签'}
            </div>
            <div className="mt-0.5 truncate font-mono text-[11px] text-slate-400">
              {imageName}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-4">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-slate-300">
              {isEn ? 'Image Tag *' : '镜像标签 *'}
            </label>
            <input
              value={selectedTag}
              onChange={(e) => setSelectedTag(e.target.value)}
              placeholder="latest"
              className="w-full rounded-lg border border-white/15 bg-black/25 px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-sky-500"
            />
          </div>

          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={isEn ? 'Filter available tags...' : '筛选可用标签...'}
              className="w-full rounded-lg border border-white/10 bg-white/5 py-1.5 pl-8 pr-2.5 text-xs outline-none focus:border-sky-500"
            />
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-white/10 bg-black/20 p-1">
            {loading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
                <span>{isEn ? 'Fetching available tags...' : '正在获取可用标签列表...'}</span>
              </div>
            ) : filteredTags.length === 0 ? (
              <div className="py-6 text-center text-[11px] text-slate-500">
                {isEn
                  ? 'No matching tags — you can type any tag above directly'
                  : '无匹配标签，可直接在上方输入框填写标签名'}
              </div>
            ) : (
              filteredTags.map((tag) => {
                const active = tag === selectedTag;
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => setSelectedTag(tag)}
                    className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left font-mono text-xs transition ${
                      active
                        ? 'bg-sky-500/20 font-semibold text-sky-300'
                        : 'text-slate-200 hover:bg-white/8'
                    }`}
                  >
                    <span className="truncate">{tag}</span>
                    {active && <Check className="h-3.5 w-3.5 shrink-0 text-sky-400" />}
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-white/10 bg-[#0e1420] px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-white/10 px-4 py-1.5 text-xs text-slate-300 hover:bg-white/5"
          >
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="button"
            disabled={!selectedTag.trim()}
            onClick={() => {
              const ref = `${imageName}:${selectedTag.trim()}`;
              onClose();
              onConfirmPull(ref);
            }}
            className="jelly-press inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-4 py-1.5 text-xs font-medium text-white hover:bg-sky-400 disabled:opacity-40"
          >
            <Download className="h-3.5 w-3.5" />
            <span>{isEn ? 'Pull Image' : '下载镜像'}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
