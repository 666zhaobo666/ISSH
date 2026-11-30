import { invoke } from '@tauri-apps/api/core';
import type { ILink, ILinkProvider, Terminal } from '@xterm/xterm';
import { isTauriRuntime } from '../transport/runtime';

const URL_REGEX = /https?:\/\/[^\s"'<>`()\[\]{}\u0000-\u001f]+/gi;

/**
 * Open an http(s) URL in the OS default browser (Tauri desktop) or a new tab (Web / Android fallback).
 */
export async function openExternalUrl(rawUrl: string): Promise<void> {
  const url = rawUrl.trim();
  if (!/^https?:\/\//i.test(url)) return;

  if (isTauriRuntime()) {
    try {
      await invoke('open_external_url', { url });
      return;
    } catch {
      // Fallback to browser window.open (e.g. Android WebView)
    }
  }

  window.open(url, '_blank', 'noopener,noreferrer');
}

function trimTrailingPunctuation(url: string): string {
  let out = url;
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (last === '.' || last === ',' || last === ';' || last === ':' || last === '!' || last === '?') {
      out = out.slice(0, -1);
      continue;
    }
    if (last === ')' && (out.match(/\(/g)?.length ?? 0) < (out.match(/\)/g)?.length ?? 0)) {
      out = out.slice(0, -1);
      continue;
    }
    break;
  }
  return out;
}

interface CharPosition {
  /** 1-based buffer row */
  y: number;
  /** 1-based cell start column */
  xStart: number;
  /** 1-based cell end column (handles wide chars) */
  xEnd: number;
}

/**
 * Custom xterm.js ILinkProvider that stitches soft-wrapped (`line.isWrapped`) lines
 * into one logical line so multi-line URLs highlight and click as a single unified link.
 */
export function createMultilineWebLinkProvider(term: Terminal): ILinkProvider {
  return {
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void) {
      const buffer = term.buffer.active;
      const targetRow = bufferLineNumber - 1; // 0-based
      const targetLine = buffer.getLine(targetRow);
      if (!targetLine) {
        callback(undefined);
        return;
      }

      // Walk backwards to the first row of this wrapped logical line
      let startRow = targetRow;
      while (startRow > 0) {
        const line = buffer.getLine(startRow);
        if (!line || !line.isWrapped) break;
        startRow -= 1;
      }

      // Walk forwards to the last row of this wrapped logical line
      let endRow = targetRow;
      while (endRow + 1 < buffer.length) {
        const nextLine = buffer.getLine(endRow + 1);
        if (!nextLine || !nextLine.isWrapped) break;
        endRow += 1;
      }

      // Build logical string and per-UTF16-code-unit cell coordinate map
      let logicalText = '';
      const charMap: CharPosition[] = [];

      for (let row = startRow; row <= endRow; row++) {
        const line = buffer.getLine(row);
        if (!line) continue;
        const isLast = row === endRow;

        // Determine rightmost non-empty cell for the last row so we don't scan trailing blanks
        let maxCol = line.length;
        if (isLast) {
          while (maxCol > 0) {
            const c = line.getCell(maxCol - 1);
            if (c && (c.getChars() !== '' || c.getWidth() === 0)) break;
            maxCol -= 1;
          }
        }

        for (let col = 0; col < maxCol; col++) {
          const cell = line.getCell(col);
          if (!cell) continue;
          const width = cell.getWidth();
          if (width === 0) continue; // trailing spacer of a 2-column wide character
          const chars = cell.getChars() || ' ';
          const xStart = col + 1;
          const xEnd = col + Math.max(1, width);
          logicalText += chars;
          for (let k = 0; k < chars.length; k++) {
            charMap.push({ y: row + 1, xStart, xEnd });
          }
        }
      }

      if (!logicalText.includes('http://') && !logicalText.includes('https://')) {
        callback(undefined);
        return;
      }

      const links: ILink[] = [];
      URL_REGEX.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = URL_REGEX.exec(logicalText)) !== null) {
        const raw = match[0];
        const cleaned = trimTrailingPunctuation(raw);
        if (!cleaned) continue;

        const startIdx = match.index;
        const endIdx = startIdx + cleaned.length - 1;
        const startPos = charMap[startIdx];
        const endPos = charMap[endIdx];
        if (!startPos || !endPos) continue;

        // Only return links that overlap the requested bufferLineNumber
        if (bufferLineNumber < startPos.y || bufferLineNumber > endPos.y) continue;

        links.push({
          range: {
            start: { x: startPos.xStart, y: startPos.y },
            end: { x: endPos.xEnd, y: endPos.y },
          },
          text: cleaned,
          activate: (_event, text) => {
            void openExternalUrl(text);
          },
        });
      }

      callback(links.length > 0 ? links : undefined);
    },
  };
}
