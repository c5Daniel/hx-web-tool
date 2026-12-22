import { hhmmssmmm } from '../utils/ops/dualUplink';

/** `<prefix>-YYYYMMDD-HHMMSS.<ext>` in local time. */
export function stampedName(prefix: string, ext: string, now = Date.now()): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${prefix}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${hhmmssmmm(now).slice(0, 6)}.${ext}`;
}

/** Save text as a file (UTF-8 with a BOM, so Excel reads it as UTF-8). */
export function downloadText(name: string, text: string, mime = 'text/plain'): void {
  const blob = new Blob(['\ufeff' + text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
