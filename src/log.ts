const PREFIX = '[pipe-redirector]';

export function log(message: string): void {
    console.log(`${PREFIX} ${message}`);
}

export function logError(message: string, err?: unknown): void {
    const detail = err instanceof Error ? err.message : String(err ?? '');
    console.error(`${PREFIX} ERROR ${message}${detail ? ': ' + detail : ''}`);
}
