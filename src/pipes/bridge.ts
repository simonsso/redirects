import * as fs from 'fs';
import * as vscode from 'vscode';
import { RedirectorPaths } from './manager';
import { log, logError } from '../log';

/**
 * Maximum bytes forwarded to the terminal per read event.
 * Protects the extension host from flooding under high-throughput output.
 */
const MAX_CHUNK_BYTES = 8192;

/**
 * How often (ms) to poll when waiting for the process to open the out pipe.
 * Modelled after the cortex-debug serial pipe polling approach.
 */
const ATTACH_POLL_MS = 200;

/** After ~60 s (300 × 200 ms) give up waiting and report a timeout. */
const ATTACH_MAX_ATTEMPTS = 300;

// ---------------------------------------------------------------------------
// PTY implementation
// ---------------------------------------------------------------------------

/**
 * Minimal VS Code Pseudoterminal that bridges user keystrokes to a callback
 * and allows the bridge to push text into the terminal display.
 */
class RedirectorPty implements vscode.Pseudoterminal {
    private readonly _writeEmitter = new vscode.EventEmitter<string>();
    private readonly _closeEmitter = new vscode.EventEmitter<void | number>();

    readonly onDidWrite: vscode.Event<string> = this._writeEmitter.event;
    readonly onDidClose: vscode.Event<void | number> = this._closeEmitter.event;

    private _inputCallback: ((data: string) => void) | null = null;

    open(_initialDimensions: vscode.TerminalDimensions | undefined): void {
        /* nothing to do on open */
    }

    close(): void {
        this._closeEmitter.fire();
    }

    /** Called by VS Code when the user types in the terminal. */
    handleInput(data: string): void {
        this._inputCallback?.(data);
    }

    /** Push output text into the terminal display. */
    write(text: string): void {
        // Enforce max chunk to avoid overloading the renderer.
        if (text.length > MAX_CHUNK_BYTES) {
            text = text.slice(0, MAX_CHUNK_BYTES) + '\r\n[pipe-redirector: output truncated]\r\n';
        }
        this._writeEmitter.fire(text);
    }

    writeLine(line: string): void {
        this._writeEmitter.fire(line + '\r\n');
    }

    setInputCallback(cb: (data: string) => void): void {
        this._inputCallback = cb;
    }

    dispose(): void {
        this._writeEmitter.dispose();
        this._closeEmitter.dispose();
    }
}

// ---------------------------------------------------------------------------
// Per-redirector bridge state
// ---------------------------------------------------------------------------

interface RedirectorBridge {
    paths: RedirectorPaths;
    pty: RedirectorPty;
    terminal: vscode.Terminal;
    outStream: fs.ReadStream | null;
    inFd: number | null;
    pollTimer: ReturnType<typeof setInterval> | null;
    pollAttempts: number;
}

// ---------------------------------------------------------------------------
// ConsoleBridge
// ---------------------------------------------------------------------------

/**
 * Bridges a set of FIFO pairs to VS Code Terminal tabs.
 *
 * Output path  (process → extension → terminal):
 *   Opens the `.out` FIFO with O_RDWR|O_NONBLOCK so the OS does not block
 *   the extension host.  Data is streamed into the PTY terminal display.
 *
 * Input path (terminal → extension → process):
 *   User keystrokes in the PTY terminal are forwarded synchronously to the
 *   `.in` FIFO.  The fd is opened lazily on first input using O_RDWR so that
 *   the open succeeds even before the process opens the read end.
 *
 * Both use O_RDWR (Linux-specific, phase-1 decision) to avoid the open-time
 * blocking that O_RDONLY / O_WRONLY impose on FIFOs with no peer yet.
 */
export class ConsoleBridge {
    private readonly bridges = new Map<number, RedirectorBridge>();

    /** Wire up terminals for every pipe pair returned by PipeManager. */
    public attach(pipes: RedirectorPaths[]): void {
        for (const p of pipes) {
            this.attachOne(p);
        }
    }

    /** Focus (show) the terminal for the given redirector index. */
    public focusTerminal(index: number): void {
        this.bridges.get(index)?.terminal.show(true);
    }

    // -----------------------------------------------------------------------

    private attachOne(paths: RedirectorPaths): void {
        const pty = new RedirectorPty();
        const terminal = vscode.window.createTerminal({
            name: `redirector-${paths.index}`,
            pty,
        });

        const bridge: RedirectorBridge = {
            paths,
            pty,
            terminal,
            outStream: null,
            inFd: null,
            pollTimer: null,
            pollAttempts: 0,
        };

        this.bridges.set(paths.index, bridge);

        // Show without stealing focus from the active editor.
        terminal.show(false);

        pty.writeLine(`[redirector-${paths.index}] pipe: ${paths.prefix}`);
        pty.writeLine(`[redirector-${paths.index}] waiting for process to open ${paths.outPath} …`);

        // User input → .in FIFO
        pty.setInputCallback((data) => this.writeToInPipe(bridge, data));

        // Process output → terminal display
        this.pollAndAttachOutPipe(bridge);
    }

    // -----------------------------------------------------------------------
    // Output path: read from .out FIFO → write to terminal
    // -----------------------------------------------------------------------

    private pollAndAttachOutPipe(bridge: RedirectorBridge): void {
        bridge.pollAttempts = 0;

        const tryAttach = (): void => {
            bridge.pollAttempts++;

            let fd: number;
            try {
                // O_RDWR avoids the blocking open on a FIFO with no writer yet.
                // O_NONBLOCK ensures we don't stall the libuv thread pool.
                fd = fs.openSync(
                    bridge.paths.outPath,
                    fs.constants.O_RDWR | fs.constants.O_NONBLOCK
                );
            } catch {
                if (bridge.pollAttempts >= ATTACH_MAX_ATTEMPTS) {
                    clearPollTimer(bridge);
                    bridge.pty.writeLine(
                        `[redirector-${bridge.paths.index}] timed out waiting for ${bridge.paths.outPath}`
                    );
                    log(`[redirector-${bridge.paths.index}] timeout waiting for out pipe`);
                }
                return;
            }

            clearPollTimer(bridge);
            log(`[redirector-${bridge.paths.index}] attached to out pipe (fd=${fd})`);
            bridge.pty.writeLine(
                `[redirector-${bridge.paths.index}] connected – ${bridge.paths.outPath}`
            );

            const stream = fs.createReadStream('', {
                fd,
                autoClose: true,
                highWaterMark: MAX_CHUNK_BYTES,
            });
            bridge.outStream = stream;

            stream.on('data', (chunk: Buffer | string) => {
                // Convert bare LF to CR+LF for proper terminal rendering.
                const text = Buffer.isBuffer(chunk)
                    ? chunk.toString('utf8').replace(/\n/g, '\r\n')
                    : chunk.replace(/\n/g, '\r\n');
                bridge.pty.write(text);
                log(`[redirector-${bridge.paths.index}] rx ${Buffer.isBuffer(chunk) ? chunk.length : chunk.length} B`);
            });

            stream.on('error', (err) => {
                logError(`[redirector-${bridge.paths.index}] out pipe read error`, err);
                bridge.outStream = null;
                // Re-attach after error; the process may restart.
                startPollTimer(bridge, tryAttach);
            });

            stream.on('close', () => {
                log(`[redirector-${bridge.paths.index}] out pipe closed`);
                bridge.outStream = null;
            });
        };

        startPollTimer(bridge, tryAttach);
        tryAttach(); // immediate first attempt
    }

    // -----------------------------------------------------------------------
    // Input path: user keystrokes → write to .in FIFO
    // -----------------------------------------------------------------------

    private writeToInPipe(bridge: RedirectorBridge, data: string): void {
        if (bridge.inFd === null) {
            try {
                // Lazy open: O_RDWR, non-blocking – succeeds even if the process
                // has not opened the read end yet.
                bridge.inFd = fs.openSync(
                    bridge.paths.inPath,
                    fs.constants.O_RDWR | fs.constants.O_NONBLOCK
                );
                log(`[redirector-${bridge.paths.index}] opened in pipe (fd=${bridge.inFd})`);
            } catch (err) {
                logError(`[redirector-${bridge.paths.index}] cannot open in pipe`, err);
                return;
            }
        }

        try {
            const buf = Buffer.from(data, 'utf8');
            fs.writeSync(bridge.inFd, buf);
            log(`[redirector-${bridge.paths.index}] tx ${buf.length} B`);
        } catch (err) {
            logError(`[redirector-${bridge.paths.index}] write error on in pipe`, err);
            // Close the stale fd so the next keystroke triggers a re-open.
            try {
                fs.closeSync(bridge.inFd!);
            } catch { /* ignore */ }
            bridge.inFd = null;
        }
    }

    // -----------------------------------------------------------------------
    // Lifecycle
    // -----------------------------------------------------------------------

    public dispose(): void {
        for (const bridge of this.bridges.values()) {
            clearPollTimer(bridge);

            if (bridge.outStream) {
                bridge.outStream.destroy();
                bridge.outStream = null;
            }

            if (bridge.inFd !== null) {
                try { fs.closeSync(bridge.inFd); } catch { /* ignore */ }
                bridge.inFd = null;
            }

            bridge.pty.dispose();
            bridge.terminal.dispose();
        }
        this.bridges.clear();
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function startPollTimer(bridge: RedirectorBridge, fn: () => void): void {
    if (!bridge.pollTimer) {
        bridge.pollTimer = setInterval(fn, ATTACH_POLL_MS);
    }
}

function clearPollTimer(bridge: RedirectorBridge): void {
    if (bridge.pollTimer) {
        clearInterval(bridge.pollTimer);
        bridge.pollTimer = null;
    }
}
