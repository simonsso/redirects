import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import { log, logError } from '../log';

/**
 * Phase 1: constant number of redirector pipe pairs created per debug session.
 * Future: drive this from launch.json / tasks.json configuration.
 */
export const REDIRECTOR_COUNT = 2;

/**
 * Paths and index for a single redirector pipe pair.
 *
 * Naming follows the QEMU pipe: convention:
 *   pipe:redirector-{n}  →  {prefix}.in  (process reads)  /  {prefix}.out  (process writes)
 *
 * From the extension's side:
 *   .in   – extension writes (user input → process)
 *   .out  – extension reads  (process output → terminal)
 */
export interface RedirectorPaths {
    /** Zero-based redirector index. */
    index: number;
    /**
     * Common path prefix. External tools reference this as `pipe:<prefix>`.
     * Example: /tmp/redirector-a1b2c3d4-0
     */
    prefix: string;
    /** FIFO read by the process, written by the extension (user input). */
    inPath: string;
    /** FIFO written by the process, read by the extension (process output). */
    outPath: string;
}

export class PipeManager {
    private pipes: RedirectorPaths[] = [];

    /**
     * Create REDIRECTOR_COUNT FIFO pairs under the OS temp directory.
     * Any stale FIFOs from a previous session with the same session hash are
     * removed before creation.
     *
     * @param sessionId  VS Code debug session ID used to namespacethe FIFOs
     *                   so concurrent sessions don't clash.
     * @param count      Number of pipe pairs to create.
     */
    public createPipes(sessionId: string, count: number = REDIRECTOR_COUNT): RedirectorPaths[] {
        this.cleanup();
        this.pipes = [];

        if (process.platform !== 'linux') {
            log('Named pipe creation is only supported on Linux in this version.');
            return [];
        }

        // Use the first 8 characters of the session ID to keep paths short.
        const sessionHash = sessionId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);

        for (let i = 0; i < count; i++) {
            const prefix = path.join(os.tmpdir(), `redirector-${sessionHash}-${i}`);
            const inPath = `${prefix}.in`;
            const outPath = `${prefix}.out`;

            safeUnlink(inPath);
            safeUnlink(outPath);

            try {
                execSync(`mkfifo "${inPath}"`);
                execSync(`mkfifo "${outPath}"`);
                log(`[redirector-${i}] created FIFOs: ${inPath}, ${outPath}`);
                this.pipes.push({ index: i, prefix, inPath, outPath });
            } catch (err) {
                logError(`[redirector-${i}] failed to create FIFOs`, err);
            }
        }

        return this.pipes;
    }

    /** Return the current list of active pipe pairs. */
    public getPipes(): RedirectorPaths[] {
        return this.pipes;
    }

    /** Remove all FIFO files from the filesystem. */
    public cleanup(): void {
        for (const pipe of this.pipes) {
            safeUnlink(pipe.inPath);
            safeUnlink(pipe.outPath);
            log(`[redirector-${pipe.index}] cleaned up FIFOs`);
        }
        this.pipes = [];
    }
}

function safeUnlink(filePath: string): void {
    try {
        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }
    } catch {
        /* ignore stale removal errors */
    }
}
