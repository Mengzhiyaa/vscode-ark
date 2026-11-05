import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import type {
    EvaluateCodeResult,
    ICodeExecutionAttribution,
    ILanguageContributionServices,
    ILanguageRuntimeSession,
    RuntimeCodeExecutionMode,
    RuntimeErrorBehavior,
} from './types/supervisor-api';
import { R_LANGUAGE_ID } from './languageIds';
import { isSyntacticRName } from './rNames';

const READY_STATES = new Set(['ready', 'idle', 'busy']);
export const RuntimeCodeExecutionModeValue = {
    Interactive: 'interactive' as RuntimeCodeExecutionMode,
    Unprocessed: 'unprocessed' as RuntimeCodeExecutionMode,
    NonInteractive: 'non-interactive' as RuntimeCodeExecutionMode,
    Silent: 'silent' as RuntimeCodeExecutionMode,
    Transient: 'transient' as RuntimeCodeExecutionMode,
} as const;
export const RuntimeErrorBehaviorValue = {
    Stop: 'stop' as RuntimeErrorBehavior,
    Continue: 'continue' as RuntimeErrorBehavior,
} as const;

export function getActiveRSession(services: ILanguageContributionServices): ILanguageRuntimeSession | undefined {
    const isReadyConsole = (session: ILanguageRuntimeSession | undefined): session is ILanguageRuntimeSession => {
        return (
            !!session &&
            session.runtimeMetadata.languageId === R_LANGUAGE_ID &&
            session.metadata.sessionMode === 'console' &&
            READY_STATES.has(session.state)
        );
    };
    const foreground = services.runtimeSessionService.foregroundSession;
    if (isReadyConsole(foreground)) {
        return foreground;
    }

    const consoleSession = services.runtimeSessionService.getConsoleSessionForLanguage(R_LANGUAGE_ID);
    if (isReadyConsole(consoleSession)) {
        return consoleSession;
    }

    return [...services.runtimeSessionService.activeSessions]
        .sort((left, right) => right.created - left.created)
        .find(isReadyConsole);
}

export async function executeRCode(
    services: ILanguageContributionServices,
    code: string,
    options: {
        focus?: boolean;
        source?: string;
        fileUri?: vscode.Uri;
        lineNumber?: number;
        allowIncomplete?: boolean;
        mode?: RuntimeCodeExecutionMode;
        errorBehavior?: RuntimeErrorBehavior;
        executionId?: string;
        executionMetadata?: Record<string, unknown>;
        direct?: boolean;
        waitForCompletion?: boolean;
    } = {},
): Promise<string | undefined> {
    const attribution: ICodeExecutionAttribution = {
        source: options.source ?? 'r.command',
        fileUri: options.fileUri,
        lineNumber: options.lineNumber,
    };

    if (options.direct) {
        const session = getActiveRSession(services);
        if (!session) {
            vscode.window.showWarningMessage('No active R session');
            return undefined;
        }

        const id = crypto.randomUUID();
        await session.execute(
            code,
            id,
            options.mode ?? RuntimeCodeExecutionModeValue.Interactive,
            options.errorBehavior ?? RuntimeErrorBehaviorValue.Continue,
            attribution,
        );
        return session.sessionId;
    }

    const sessionId = getActiveRSession(services)?.sessionId;
    let finished!: () => void;
    let failed!: (error: Error) => void;
    const completion = options.waitForCompletion
        ? new Promise<void>((resolve, reject) => {
              finished = resolve;
              failed = reject;
          })
        : undefined;
    const args: Parameters<typeof services.positronConsoleService.executeCode> = [
        R_LANGUAGE_ID,
        sessionId,
        code,
        attribution,
        options.focus ?? true,
        options.allowIncomplete,
        options.mode,
        options.errorBehavior,
        options.executionId,
        options.fileUri,
        options.executionMetadata,
    ];
    if (completion) {
        args.push({ onFinished: finished, onFailed: failed });
    }
    const submission = services.positronConsoleService.executeCode(...args);
    if (!completion) {
        return submission;
    }
    const [acceptedSessionId] = await Promise.all([submission, completion]);
    return acceptedSessionId;
}

export async function evaluateRCode(
    services: ILanguageContributionServices,
    code: string,
): Promise<EvaluateCodeResult | undefined> {
    const session = getActiveRSession(services);
    if (!session) {
        vscode.window.showWarningMessage('No active R session');
        return undefined;
    }

    return session.evaluate(code);
}

export function quoteRString(value: string): string {
    return JSON.stringify(value.replace(/\\/g, '/'));
}

export async function getFilePathForCommand(resource?: vscode.Uri): Promise<string | undefined> {
    const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri || uri.scheme !== 'file') {
        return undefined;
    }

    try {
        await vscode.workspace.fs.stat(uri);
    } catch {
        return undefined;
    }

    return uri.fsPath.replace(/\\/g, '/');
}

export function defaultRVariableName(filePath: string): string {
    const baseName = path.basename(filePath, path.extname(filePath));
    const sanitized = baseName.replace(/[^a-zA-Z0-9_.]/g, '_');
    if (!sanitized) {
        return 'r_object';
    }
    return isSyntacticRName(sanitized) ? sanitized : `r_${sanitized}`;
}
