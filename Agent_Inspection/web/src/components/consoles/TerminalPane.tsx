import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { ConsoleServerMessage } from '../../../../daemon/pty/types.ts';
import { consoleSocket, isRemote, type ConsoleKind } from '../../api.ts';
import { AGENT_NEWLINE, clipboardActionFor, isAgentShiftEnter, openableLink } from './terminalKeys.ts';

const SCROLLBACK_LINES = 5000;
const THEME = { background: '#0b0b0d', foreground: '#e6e6ea', cursor: '#e6e6ea', selectionBackground: '#2c3a55' };
/** The daemon accepts at most 64 KiB per message; a big paste goes up in pieces well under that. */
const INPUT_CHUNK_CHARS = 16 * 1024;
const CLOSE_NO_SUCH_CONSOLE = 4404;
const BASE_FONT_PX = 13;
/** xterm cannot measure a cell much smaller than this; far-out overview zooms stop shrinking the text here. */
const MIN_FONT_PX = 2;
/** Refitting waits for a resize or zoom gesture to settle, so the program in the terminal is not redrawn on every frame. */
const FIT_DELAY_MS = 120;
/** How long a copy notice stays on the pane. */
const NOTICE_MS = 1800;

const fontFor = (scale: number): number => Math.max(MIN_FONT_PX, BASE_FONT_PX * scale);
/** How far each step shrinks the font when a scaled grid still overflows the tile (cell sizes round, so scaling is not exact). */
const FOLLOW_SHRINK = 0.96;
const FOLLOW_STEPS = 6;

type Grid = { readonly cols: number; readonly rows: number };

const dim = (text: string): string => `\r\n\x1b[2m[${text}]\x1b[0m\r\n`;

/**
 * Opens a link from terminal output in the operator's browser. In the desktop app the window-open handler hands it
 * to the system browser; anything that is not plain http(s) is ignored.
 */
function openLink(_event: MouseEvent, uri: string): void {
  const target = openableLink(uri);
  if (target) window.open(target, '_blank', 'noopener,noreferrer');
}

function parseMessage(raw: unknown): ConsoleServerMessage | undefined {
  try {
    return JSON.parse(String(raw)) as ConsoleServerMessage;
  } catch {
    return undefined;
  }
}

/**
 * One live terminal: xterm.js drawing the output of a console's real pseudo-terminal, and sending keystrokes back.
 * `scale` is the canvas zoom: the font grows and shrinks with the tile, so the same columns and rows stay in view at
 * any zoom. (A CSS transform would do that too, but it breaks xterm's mouse selection and FitAddon's measuring.)
 */
export function TerminalPane({ consoleId, label, kind, scale = 1 }: {
  readonly consoleId: string;
  readonly label: string;
  /** Agent consoles (Claude Code, Codex) get Shift+Enter as "new line"; a shell keeps xterm's default. */
  readonly kind?: ConsoleKind;
  readonly scale?: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  const kindRef = useRef(kind);
  kindRef.current = kind;
  const live = useRef<{ readonly terminal: Terminal; readonly refit: () => void } | undefined>(undefined);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const [notice, setNotice] = useState<string>();

  // Before paint, so the text and the tile change size in the same frame.
  useLayoutEffect(() => {
    const current = live.current;
    if (!current) return;
    current.terminal.options.fontSize = fontFor(scale);
    current.refit();
  }, [scale]);

  useEffect(() => {
    const element = host.current;
    if (!element) return undefined;
    const terminal = new Terminal({
      fontFamily: '"Cascadia Mono", Consolas, "SF Mono", Menlo, monospace',
      fontSize: fontFor(scaleRef.current),
      cursorBlink: true,
      scrollback: SCROLLBACK_LINES,
      theme: THEME,
      // Links the program marks itself (OSC 8, as Claude Code prints them). xterm's default opens a blank window
      // first and then navigates it, which the desktop app refuses, so these links did nothing.
      linkHandler: { activate: openLink, allowNonHttpProtocols: false },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    // Plain addresses in the output become clickable too.
    terminal.loadAddon(new WebLinksAddon(openLink));
    terminal.open(element);
    const socket = consoleSocket(consoleId);
    /** Replaying old output makes xterm answer its terminal queries again; those answers are not keystrokes. */
    let replayed = false;
    const send = (message: unknown) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
    /** The size the daemon last heard, so zooming (same columns and rows, different font) sends nothing. */
    let sentSize = '';
    /*
     * The console's real grid, as the daemon reports it. On this machine the pane sets it by fitting its tile. A phone
     * or tablet only asks; while the console is also open here, it draws the desktop's grid with a smaller font, so the
     * console keeps one shape everywhere instead of reflowing each time another device looks at it.
     */
    const follower = isRemote();
    let shared: Grid | undefined;
    let wanted: Grid | undefined;
    const follow = (grid: Grid, fits: Grid) => {
      const base = fontFor(scaleRef.current);
      let font = Math.max(MIN_FONT_PX, base * Math.min(1, fits.cols / grid.cols, fits.rows / grid.rows));
      for (let step = 0; step < FOLLOW_STEPS; step += 1) {
        if (terminal.options.fontSize !== font) terminal.options.fontSize = font;
        const room = fit.proposeDimensions();
        if (!room || font <= MIN_FONT_PX || (room.cols >= grid.cols && room.rows >= grid.rows)) break;
        font = Math.max(MIN_FONT_PX, font * FOLLOW_SHRINK);
      }
      if (terminal.cols !== grid.cols || terminal.rows !== grid.rows) terminal.resize(grid.cols, grid.rows);
    };
    const draw = () => {
      if (!wanted) return;
      if (!follower || !shared || (shared.cols === wanted.cols && shared.rows === wanted.rows)) {
        // Back to this tile's own grid: undo any smaller font used while following another device's.
        const base = fontFor(scaleRef.current);
        if (terminal.options.fontSize !== base) terminal.options.fontSize = base;
        if (terminal.cols !== wanted.cols || terminal.rows !== wanted.rows) terminal.resize(wanted.cols, wanted.rows);
        return;
      }
      follow(shared, wanted);
    };
    const sync = () => {
      if (!element.clientWidth || !element.clientHeight) return;
      // Zoomed out past the smallest font, the text no longer shrinks with the tile. Refitting there would squeeze the
      // real terminal down to a few columns, so its size is left as it was until the zoom comes back.
      if (BASE_FONT_PX * scaleRef.current < MIN_FONT_PX) return;
      const base = fontFor(scaleRef.current);
      if (terminal.options.fontSize !== base) terminal.options.fontSize = base;
      const room = fit.proposeDimensions();
      if (!room || !Number.isFinite(room.cols) || !Number.isFinite(room.rows)) return;
      wanted = { cols: room.cols, rows: room.rows };
      draw();
      const size = `${wanted.cols}x${wanted.rows}`;
      if (size === sentSize || socket.readyState !== WebSocket.OPEN) return;
      send({ type: 'resize', cols: wanted.cols, rows: wanted.rows });
      sentSize = size;
    };
    let fitTimer: ReturnType<typeof setTimeout> | undefined;
    const refit = () => {
      clearTimeout(fitTimer);
      fitTimer = setTimeout(sync, FIT_DELAY_MS);
    };
    live.current = { terminal, refit };
    socket.onopen = sync;
    socket.onmessage = (event) => {
      const message = parseMessage(event.data);
      if (!message) return;
      if (message.type === 'size') { shared = { cols: message.cols, rows: message.rows }; draw(); }
      else if (message.type === 'replay') terminal.write(message.data, () => { replayed = true; });
      else if (message.type === 'output') terminal.write(message.data);
      else if (message.type === 'exit') terminal.write(dim(`process exited with code ${message.code}`));
      else terminal.write(dim('this console was closed'));
    };
    socket.onclose = (event) => {
      terminal.write(dim(event.code === CLOSE_NO_SUCH_CONSOLE ? 'this console was closed' : 'disconnected'));
    };
    // xterm sends Shift+Enter as a bare carriage return, which submits the prompt. Every phase of the key
    // (keydown, keypress, keyup) is swallowed so xterm adds no "\r" of its own; keydown sends the newline once.
    let noticeTimer: ReturnType<typeof setTimeout> | undefined;
    const flash = (text: string) => {
      clearTimeout(noticeTimer);
      setNotice(text);
      noticeTimer = setTimeout(() => setNotice(undefined), NOTICE_MS);
    };
    const copySelection = () => {
      const text = terminal.getSelection();
      if (!text) return;
      if (!navigator.clipboard) { flash('Clipboard access is unavailable here'); return; }
      navigator.clipboard.writeText(text).then(
        () => { terminal.clearSelection(); flash('Copied'); },
        () => flash('Could not copy. Clipboard access was refused.'),
      );
    };
    terminal.attachCustomKeyEventHandler((event) => {
      const clipboard = clipboardActionFor(event, terminal.hasSelection());
      if (clipboard === 'copy') {
        if (event.type === 'keydown') { event.preventDefault(); copySelection(); }
        return false;
      }
      // Left to the browser: its native paste lands in xterm's input, which sends it like typing.
      if (clipboard === 'paste') return false;
      if (!isAgentShiftEnter(event, kindRef.current)) return true;
      if (event.type === 'keydown') {
        event.preventDefault();
        if (replayed) send({ type: 'input', data: AGENT_NEWLINE });
      }
      return false;
    });
    const typing = terminal.onData((data) => {
      if (!replayed) return;
      for (let start = 0; start < data.length; start += INPUT_CHUNK_CHARS) {
        send({ type: 'input', data: data.slice(start, start + INPUT_CHUNK_CHARS) });
      }
    });
    const observer = new ResizeObserver(refit);
    observer.observe(element);
    return () => {
      live.current = undefined;
      clearTimeout(fitTimer);
      clearTimeout(noticeTimer);
      observer.disconnect();
      typing.dispose();
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.close();
      terminal.dispose();
    };
  }, [consoleId]);

  return <div className="terminal-pane" role="group" aria-label={`Terminal: ${label}`}>
    <div className="terminal-pane-host" ref={host} />
    <div className="terminal-notice" role="status" aria-live="polite" hidden={!notice}>{notice}</div>
  </div>;
}
