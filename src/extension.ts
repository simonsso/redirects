import * as vscode from 'vscode';
import { PipeManager, REDIRECTOR_COUNT } from './pipes/manager';
import { ConsoleBridge } from './pipes/bridge';
import { log, logError } from './log';

interface SessionState {
    manager: PipeManager;
    bridge: ConsoleBridge;
}

const sessions = new Map<string, SessionState>();

export function activate(context: vscode.ExtensionContext): void {
    log('activating');

    context.subscriptions.push(
        vscode.debug.onDidStartDebugSession((session) => {
            log(`debug session started: ${session.id} (${session.name})`);

            try {
                const manager = new PipeManager();
                const bridge = new ConsoleBridge();
                const pipes = manager.createPipes(session.id, REDIRECTOR_COUNT);

                bridge.attach(pipes);
                sessions.set(session.id, { manager, bridge });

                // Announce pipe paths in the Debug Console so other tools can discover them.
                const pipeList = pipes
                    .map((p) => `  pipe:${p.prefix}  (in: ${p.inPath}  out: ${p.outPath})`)
                    .join('\n');
                vscode.debug.activeDebugConsole.appendLine(
                    `[Redirector] ${pipes.length} bidirectional pipe pair(s) active:\n${pipeList}`
                );
            } catch (err) {
                logError('Failed to set up pipes for session', err);
            }
        }),

        vscode.debug.onDidTerminateDebugSession((session) => {
            log(`debug session terminated: ${session.id}`);
            tearDownSession(session.id);
        }),

        vscode.commands.registerCommand('redirector.selectActive', async () => {
            const activeSession = vscode.debug.activeDebugSession;
            if (!activeSession) {
                vscode.window.showWarningMessage('No active debug session.');
                return;
            }

            const state = sessions.get(activeSession.id);
            if (!state) {
                vscode.window.showWarningMessage('No redirector active for this debug session.');
                return;
            }

            const pipes = state.manager.getPipes();
            if (pipes.length === 0) {
                vscode.window.showWarningMessage('No active redirectors.');
                return;
            }

            const items = pipes.map((p) => ({
                label: `redirector-${p.index}`,
                description: `pipe:${p.prefix}`,
            }));

            const pick = await vscode.window.showQuickPick(items, {
                placeHolder: 'Select a redirector terminal to focus',
            });

            if (pick) {
                state.bridge.focusTerminal(
                    parseInt(pick.label.replace('redirector-', ''), 10)
                );
            }
        })
    );
}

export function deactivate(): void {
    log('deactivating');
    for (const id of Array.from(sessions.keys())) {
        tearDownSession(id);
    }
}

function tearDownSession(sessionId: string): void {
    const state = sessions.get(sessionId);
    if (!state) {
        return;
    }
    try {
        state.bridge.dispose();
        state.manager.cleanup();
    } catch (err) {
        logError('Error during session teardown', err);
    }
    sessions.delete(sessionId);
}
