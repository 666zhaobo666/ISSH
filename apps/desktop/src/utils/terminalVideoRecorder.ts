import type { ITheme, Terminal } from '@xterm/xterm';

const ANSI_16_FALLBACK = [
  '#0b0e13', '#f07878', '#62ce88', '#e8c048',
  '#6ea0f0', '#c68ce6', '#58c8d2', '#dad7d1',
  '#7a766f', '#ff9696', '#8ce6a8', '#f5d66e',
  '#96beff', '#deaaf8', '#82e0e8', '#f0eee9',
];

function ansi256ToHex(index: number, theme: ITheme): string {
  if (index < 16) {
    const map: Array<string | undefined> = [
      theme.black, theme.red, theme.green, theme.yellow,
      theme.blue, theme.magenta, theme.cyan, theme.white,
      theme.brightBlack, theme.brightRed, theme.brightGreen, theme.brightYellow,
      theme.brightBlue, theme.brightMagenta, theme.brightCyan, theme.brightWhite,
    ];
    return map[index] || ANSI_16_FALLBACK[index];
  }
  if (index < 232) {
    const n = index - 16;
    const r = Math.floor(n / 36);
    const g = Math.floor((n % 36) / 6);
    const b = n % 6;
    const v = (c: number) => (c === 0 ? 0 : 55 + c * 40);
    return `rgb(${v(r)},${v(g)},${v(b)})`;
  }
  const gray = 8 + (index - 232) * 10;
  return `rgb(${gray},${gray},${gray})`;
}

function rgbIntToHex(rgb: number): string {
  const r = (rgb >> 16) & 0xff;
  const g = (rgb >> 8) & 0xff;
  const b = rgb & 0xff;
  return `rgb(${r},${g},${b})`;
}

function pickVideoMimeType(): { mimeType: string; ext: 'mp4' | 'webm' } {
  if (typeof MediaRecorder === 'undefined') {
    return { mimeType: 'video/mp4', ext: 'mp4' };
  }
  const mp4Candidates = [
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4;codecs=avc1',
    'video/mp4',
  ];
  for (const m of mp4Candidates) {
    if (MediaRecorder.isTypeSupported(m)) {
      return { mimeType: m, ext: 'mp4' };
    }
  }
  const webmCandidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  for (const m of webmCandidates) {
    if (MediaRecorder.isTypeSupported(m)) {
      return { mimeType: m, ext: 'webm' };
    }
  }
  return { mimeType: '', ext: 'webm' };
}

/**
 * Records the entire visible xterm.js screen (starting immediately from frame 0,
 * never black even under WebGL) to an MP4 (H.264) video blob via Canvas + MediaRecorder.
 */
export class TerminalVideoRecorder {
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private timerId: number | null = null;
  private lastBlob: Blob | null = null;
  private lastExt: 'mp4' | 'webm' = 'mp4';
  private mimeType = 'video/mp4';

  start(term: Terminal, getTheme: () => ITheme) {
    this.stopSyncOnly();
    this.chunks = [];
    this.lastBlob = null;

    const picked = pickVideoMimeType();
    this.mimeType = picked.mimeType;
    this.lastExt = picked.ext;

    const fontSize = Math.round(term.options.fontSize ?? 14);
    const lineHeight = term.options.lineHeight ?? 1.25;
    const fontFamily =
      term.options.fontFamily || '"JetBrains Mono", Consolas, monospace';

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const padX = 16;
    const padY = 14;
    ctx.font = `${fontSize}px ${fontFamily}`;
    const cellW = Math.max(7, Math.ceil(ctx.measureText('W').width));
    const cellH = Math.max(14, Math.ceil(fontSize * lineHeight));
    const cols = Math.max(40, term.cols);
    const rows = Math.max(12, term.rows);

    // Ensure even dimensions for H.264 MP4 encoders
    const rawW = cols * cellW + padX * 2;
    const rawH = rows * cellH + padY * 2;
    canvas.width = rawW % 2 === 0 ? rawW : rawW + 1;
    canvas.height = rawH % 2 === 0 ? rawH : rawH + 1;

    const drawFrame = () => {
      const theme = getTheme();
      const bg = theme.background || '#0b0e13';
      const fg = theme.foreground || '#e2e7ee';
      const cursorColor = theme.cursor || '#e2e7ee';

      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.textBaseline = 'top';

      const buf = term.buffer.active;
      const startY = buf.viewportY;
      const cell = buf.getNullCell();

      for (let r = 0; r < term.rows; r++) {
        const line = buf.getLine(startY + r);
        if (!line) continue;
        const y = padY + r * cellH;
        for (let c = 0; c < term.cols; c++) {
          line.getCell(c, cell);
          if (!cell) continue;
          const ch = cell.getChars();
          const width = cell.getWidth();
          if (width === 0) continue;

          const x = padX + c * cellW;
          const isInverse = Boolean(cell.isInverse());

          let cellBg: string | null = null;
          if (cell.isBgPalette()) {
            cellBg = ansi256ToHex(cell.getBgColor(), theme);
          } else if (cell.isBgRGB()) {
            cellBg = rgbIntToHex(cell.getBgColor());
          }

          let cellFg = fg;
          if (cell.isFgPalette()) {
            cellFg = ansi256ToHex(cell.getFgColor(), theme);
          } else if (cell.isFgRGB()) {
            cellFg = rgbIntToHex(cell.getFgColor());
          }

          const finalBg = isInverse ? cellFg : cellBg;
          const finalFg = isInverse ? cellBg || bg : cellFg;

          if (finalBg) {
            ctx.fillStyle = finalBg;
            ctx.fillRect(x, y, cellW * width, cellH);
          }

          if (ch && ch !== ' ') {
            ctx.font = `${cell.isBold() ? 'bold ' : ''}${fontSize}px ${fontFamily}`;
            ctx.fillStyle = finalFg;
            ctx.fillText(ch, x, y + Math.floor((cellH - fontSize) / 2));
          }
        }
      }

      // Draw active cursor
      const cx = padX + buf.cursorX * cellW;
      const cy = padY + buf.cursorY * cellH;
      ctx.fillStyle = cursorColor;
      ctx.globalAlpha = 0.75;
      ctx.fillRect(cx, cy, Math.max(2, Math.floor(cellW * 0.25)), cellH);
      ctx.globalAlpha = 1;
    };

    // Paint frame 0 immediately so the recording starts with the full current terminal screen!
    drawFrame();

    const stream = canvas.captureStream(24);
    const options: MediaRecorderOptions = this.mimeType
      ? { mimeType: this.mimeType, videoBitsPerSecond: 2_500_000 }
      : { videoBitsPerSecond: 2_500_000 };
    const rec = new MediaRecorder(stream, options);
    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };
    rec.start(250);
    this.recorder = rec;
    this.timerId = window.setInterval(drawFrame, 42);
  }

  private stopSyncOnly() {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.recorder && this.recorder.state !== 'inactive') {
      try {
        this.recorder.stop();
      } catch {
        // ignore
      }
    }
    this.recorder = null;
  }

  async stop(): Promise<boolean> {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    const rec = this.recorder;
    this.recorder = null;
    if (!rec || rec.state === 'inactive') {
      return Boolean(this.lastBlob);
    }

    await new Promise<void>((resolve) => {
      rec.onstop = () => resolve();
      try {
        rec.stop();
      } catch {
        resolve();
      }
    });

    if (this.chunks.length > 0) {
      this.lastBlob = new Blob(this.chunks, {
        type: this.mimeType || 'video/mp4',
      });
      return true;
    }
    return false;
  }

  exportFile(filenamePrefix: string): boolean {
    if (!this.lastBlob) return false;
    const url = URL.createObjectURL(this.lastBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${filenamePrefix}.${this.lastExt}`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 3000);
    return true;
  }

  dispose() {
    this.stopSyncOnly();
    this.chunks = [];
    this.lastBlob = null;
  }
}
