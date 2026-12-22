import { useCallback, useEffect, useRef, useState } from 'react';
import { ConsoleLine, LineSplitter } from '../utils/consoleLog';
import { DriverMode, SerialTransport } from '../utils/serialTransport';

// Read-only capture of the gateway's console port (COM17 on the DK) for the
// dual-module uplink card. A second SerialTransport, independent of
// useGateway's: it never writes, and closing it touches nothing on the Modbus
// side. Lives in the card, so it closes when the card unmounts (port closed,
// tab left).

const CONSOLE_BAUD = 115200;
/** Keep at most this many lines (about 10 MB of text at the worst). */
const MAX_LINES = 100_000;
/** Re-render at most this often while lines pour in. */
const RENDER_MS = 500;

export interface ConsoleCapture {
  open: boolean;
  /** Lines so far; read it in a memo keyed on `version`. */
  lines: ConsoleLine[];
  /** Bumped when `lines` changed (throttled). */
  version: number;
  /** Total lines received since connect. */
  count: number;
  /** PC time of connect, or null. */
  openedAt: number | null;
  error: string | null;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  /** Forget the lines (the card's record was cleared). */
  clear: () => void;
}

/** After connecting, re-render once this late so a silent port can be reported. */
export const CONSOLE_SILENT_MS = 6000;

export function useConsoleCapture(driver: DriverMode): ConsoleCapture {
  const transport = useRef<SerialTransport | null>(null);
  const lines = useRef<ConsoleLine[]>([]);
  const received = useRef(0);
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState(0);
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bump = useCallback(() => {
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setVersion((v) => v + 1);
    }, RENDER_MS);
  }, []);

  const disconnect = useCallback(async () => {
    const tr = transport.current;
    transport.current = null;
    setOpen(false);
    if (tr) await tr.close();
  }, []);

  const connect = useCallback(async () => {
    if (transport.current) return;
    setError(null);
    const tr = new SerialTransport();
    try {
      await tr.open(driver, CONSOLE_BAUD);
    } catch (e) {
      const err = e as Error;
      // The user closed the picker: nothing to report.
      if (err.name !== 'NotFoundError') setError(`failed:${err.message}`);
      return;
    }
    const splitter = new LineSplitter();
    // Lines from an earlier connection stay: the record may still hold their uploads.
    tr.subscribe((chunk) => {
      const got = splitter.feed(chunk, Date.now());
      tr.flushInput(); // the pump's own buffer is not used here
      if (!got.length) return;
      received.current += got.length;
      const all = lines.current;
      all.push(...got);
      if (all.length > MAX_LINES) all.splice(0, all.length - MAX_LINES);
      bump();
    });
    tr.onLost = (err) => {
      transport.current = null;
      setOpen(false);
      setError(`lost:${(err as Error)?.message ?? String(err)}`);
      setVersion((v) => v + 1);
    };
    transport.current = tr;
    received.current = 0;
    setOpenedAt(Date.now());
    setOpen(true);
    setVersion((v) => v + 1);
    setTimeout(() => setVersion((v) => v + 1), CONSOLE_SILENT_MS + 100);
  }, [driver, bump]);

  const clear = useCallback(() => {
    lines.current = [];
    setVersion((v) => v + 1);
  }, []);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      void transport.current?.close();
      transport.current = null;
    },
    [],
  );

  return {
    open,
    lines: lines.current,
    version,
    count: received.current,
    openedAt,
    error,
    connect,
    disconnect,
    clear,
  };
}
