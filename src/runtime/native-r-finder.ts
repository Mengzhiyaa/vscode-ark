import * as ch from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as rpc from 'vscode-jsonrpc/node';
import type {
    DiscoverySource as RetDiscoverySource,
    EnvManager as RetEnvManagerInfo,
    LocatorMetadata as RetLocatorMetadata,
    RInstallation as RetRInstallation,
    RVersionsOverlay as RetRVersionsOverlay,
} from '../generated/ret-protocol';

const isWindows = process.platform === 'win32';

function getRetBinaryName(): string {
    return isWindows ? 'ret.exe' : 'ret';
}

function resolveRetPath(extensionPath: string): string | undefined {
    const configuredPath = vscode.workspace.getConfiguration('ark').get<string>('ret.path');
    if (configuredPath && fs.existsSync(configuredPath)) {
        return configuredPath;
    }

    const bundledPath = path.join(extensionPath, 'resources', 'ret', getRetBinaryName());
    if (fs.existsSync(bundledPath)) {
        return bundledPath;
    }

    return undefined;
}

type OptionalPayload<T> = {
    [K in keyof T]?: Exclude<T[K], null>;
};

export type NativeDiscoverySource = RetDiscoverySource;
export type NativeREnvManagerInfo = OptionalPayload<RetEnvManagerInfo>;
export type NativeREnvLocatorMetadata = RetLocatorMetadata;
export type NativeREnvRVersionsOverlay = OptionalPayload<RetRVersionsOverlay>;
type RetWireLocatorMetadata =
    | { type: 'conda'; environment_path: string }
    | { type: 'pixi'; environment_path: string; manifest_path: string | null; environment_name: string | null }
    | { type: 'module'; module_name: string; startup_command: string };

export type NativeREnvInfo = Omit<
    OptionalPayload<RetRInstallation>,
    'manager' | 'locatorMetadata' | 'rversionsOverlay' | 'discoveredBy' | 'environmentVariables'
> & {
    manager?: NativeREnvManagerInfo;
    locatorMetadata?: NativeREnvLocatorMetadata | RetWireLocatorMetadata;
    rversionsOverlay?: NativeREnvRVersionsOverlay;
    discoveredBy?: NativeDiscoverySource[];
    environmentVariables?: Record<string, string>;
};

interface NativeLog {
    level: string;
    message: string;
}

function normalizeNativeManager(manager: RetEnvManagerInfo | null | undefined): NativeREnvManagerInfo | undefined {
    if (!manager) {
        return undefined;
    }

    return {
        tool: manager.tool,
        executable: manager.executable,
        version: manager.version ?? undefined,
    };
}

function normalizeNativeRVersionsOverlay(
    overlay: RetRVersionsOverlay | null | undefined,
): NativeREnvRVersionsOverlay | undefined {
    if (!overlay) {
        return undefined;
    }

    return {
        label: overlay.label ?? undefined,
        script: overlay.script ?? undefined,
        repo: overlay.repo ?? undefined,
        library: overlay.library ?? undefined,
        module: overlay.module ?? undefined,
        moduleStartupCommand: overlay.moduleStartupCommand ?? undefined,
    };
}

function normalizeEnvironmentVariables(
    environmentVariables: RetRInstallation['environmentVariables'],
): Record<string, string> | undefined {
    if (!environmentVariables) {
        return undefined;
    }

    const normalized = Object.fromEntries(
        Object.entries(environmentVariables).filter((entry) => entry[1] !== undefined),
    ) as Record<string, string>;

    return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeNativeREnvInfo(env: RetRInstallation): NativeREnvInfo {
    return {
        displayName: env.displayName ?? undefined,
        name: env.name ?? undefined,
        executable: env.executable ?? undefined,
        kind: env.kind ?? undefined,
        version: env.version ?? undefined,
        home: env.home ?? undefined,
        manager: normalizeNativeManager(env.manager),
        arch: env.arch ?? undefined,
        knownExecutables: env.knownExecutables ?? undefined,
        symlinks: env.symlinks ?? undefined,
        discoveredBy: env.discoveredBy ?? undefined,
        locatorMetadata: env.locatorMetadata ?? undefined,
        rversionsOverlay: normalizeNativeRVersionsOverlay(env.rversionsOverlay),
        scriptPath: env.scriptPath ?? undefined,
        startupCommand: env.startupCommand ?? undefined,
        environmentVariables: normalizeEnvironmentVariables(env.environmentVariables),
        orthogonal: env.orthogonal ?? undefined,
        error: env.error ?? undefined,
    };
}

interface ConfigurationOptions {
    workspaceDirectories?: string[];
    environmentDirectories?: string[];
    searchDirectories?: string[];
    executables?: string[];
    condaExecutable?: string;
    rigExecutable?: string;
    cacheDirectory?: string;
}

export interface NativeRFinder extends vscode.Disposable {
    readonly available: boolean;
    refresh(): AsyncIterable<NativeREnvInfo>;
    find(searchPath: string): Promise<NativeREnvInfo[]>;
    resolve(executable: string): Promise<NativeREnvInfo>;
}

interface RetSession {
    connection: rpc.MessageConnection;
    process: ch.ChildProcessWithoutNullStreams;
    closed: Promise<void>;
    lastConfiguration?: string;
    configuring?: Promise<void>;
    refresh?: RefreshBatch;
}

/** Concurrent refresh callers can replay results already received and then follow new ones. */
class RefreshBatch {
    private readonly items: NativeREnvInfo[] = [];
    private readonly changed = new vscode.EventEmitter<void>();
    private finished = false;
    private failure?: Error;

    add(item: NativeREnvInfo): void {
        this.items.push(item);
        this.changed.fire();
    }

    finish(error?: Error): void {
        this.failure = error;
        this.finished = true;
        this.changed.fire();
        this.changed.dispose();
    }

    async *read(): AsyncIterable<NativeREnvInfo> {
        let index = 0;
        while (true) {
            while (index < this.items.length) {
                yield this.items[index++];
            }
            if (this.failure) {
                throw this.failure;
            }
            if (this.finished) {
                return;
            }
            await new Promise<void>((resolve) => {
                const listener = this.changed.event(() => {
                    listener.dispose();
                    resolve();
                });
            });
        }
    }
}

export class NativeRFinderImpl implements NativeRFinder {
    private session?: RetSession;
    private readonly retPath?: string;
    private disposed = false;
    private readonly closing = new Set<Promise<void>>();

    constructor(
        extensionPath: string,
        private readonly outputChannel: vscode.LogOutputChannel,
        private readonly cacheDirectory?: string,
        private readonly timeoutMs = 60_000,
    ) {
        this.retPath = resolveRetPath(extensionPath);
        if (!this.retPath) {
            this.outputChannel.info('[NativeRFinder] RET binary not found. Native R discovery unavailable.');
        }
    }

    get available(): boolean {
        return !!this.retPath && !this.disposed;
    }

    async resolve(executable: string): Promise<NativeREnvInfo> {
        const session = await this.configuredSession();
        const result = await this.request<RetRInstallation>(session, 'resolve', { executable });
        return normalizeNativeREnvInfo(result);
    }

    async find(searchPath: string): Promise<NativeREnvInfo[]> {
        if (!this.available) {
            return [];
        }
        const session = await this.configuredSession();
        const results = await this.request<RetRInstallation[] | null>(session, 'find', { searchPath });
        return this.resolveIncompleteEnvironments(session, (results ?? []).map(normalizeNativeREnvInfo));
    }

    async *refresh(): AsyncIterable<NativeREnvInfo> {
        if (!this.available) {
            return;
        }
        const session = await this.configuredSession();
        if (!session.refresh) {
            const batch = new RefreshBatch();
            session.refresh = batch;
            void this.collectRefreshResults(session, batch)
                .then(
                    () => batch.finish(),
                    (error) => batch.finish(error),
                )
                .finally(() => {
                    session.refresh = undefined;
                });
        }
        yield* session.refresh.read();
    }

    dispose(): void {
        this.disposed = true;
        if (this.session) {
            this.close(this.session);
        }
    }

    async shutdown(): Promise<void> {
        this.dispose();
        await Promise.all(this.closing);
    }

    private close(session: RetSession): void {
        if (this.session !== session) {
            return;
        }
        this.session = undefined;
        session.connection.dispose();
        const proc = session.process;
        // EOF allows RET to finish its three-second probe cleanup before forced termination.
        proc.stdin.end();
        const timer = setTimeout(() => {
            if (proc.exitCode === null && proc.signalCode === null) {
                proc.kill('SIGKILL');
            }
        }, 4000);
        timer.unref();
        this.closing.add(session.closed);
        void session.closed.then(() => {
            clearTimeout(timer);
            this.closing.delete(session.closed);
        });
    }

    private async request<T>(session: RetSession, method: string, params: object): Promise<T> {
        if (session !== this.session) {
            throw new Error('RET connection closed');
        }
        // RET notifications lack request IDs. Retire a stalled connection so a
        // late installation cannot be confused with the next inventory.
        let timeout: Error | undefined;
        const timer = setTimeout(() => {
            timeout = new Error(`RET ${method} timed out after ${this.timeoutMs}ms`);
            this.outputChannel.warn(`[NativeRFinder] ${timeout.message}`);
            this.close(session);
        }, this.timeoutMs);
        try {
            return await session.connection.sendRequest<T>(method, params);
        } catch (error) {
            throw timeout ?? error;
        } finally {
            clearTimeout(timer);
        }
    }

    private start(retPath: string): RetSession {
        this.outputChannel.info(`[NativeRFinder] Starting RET server: ${retPath}`);
        const proc = ch.spawn(retPath, ['server'], { env: process.env, windowsHide: true });
        const connection = rpc.createMessageConnection(
            new rpc.StreamMessageReader(proc.stdout),
            new rpc.StreamMessageWriter(proc.stdin),
        );
        const closed = new Promise<void>((resolve) => proc.once('close', () => resolve()));
        const session: RetSession = { connection, process: proc, closed };
        proc.stderr.on('data', (data) => {
            if (!this.disposed) {
                this.outputChannel.error(`[RET stderr] ${data.toString()}`);
            }
        });
        const fail = (error: Error) => {
            if (session === this.session) {
                this.outputChannel.error(`[NativeRFinder] RET connection error: ${error.message}`);
                this.close(session);
            }
        };
        proc.on('error', fail);
        proc.stdin.on('error', fail);
        proc.once('close', () => this.close(session));
        connection.onError(([error]) => fail(error));
        connection.onClose(() => this.close(session));
        connection.onNotification('log', (data: NativeLog) => {
            switch (data.level) {
                case 'info':
                    this.outputChannel.info(`[RET] ${data.message}`);
                    break;
                case 'warning':
                    this.outputChannel.warn(`[RET] ${data.message}`);
                    break;
                case 'error':
                    this.outputChannel.error(`[RET] ${data.message}`);
                    break;
                case 'debug':
                    this.outputChannel.debug(`[RET] ${data.message}`);
                    break;
                default:
                    this.outputChannel.trace(`[RET] ${data.message}`);
            }
        });
        connection.onNotification('telemetry', (data: unknown) => {
            this.outputChannel.debug(`[RET telemetry] ${JSON.stringify(data)}`);
        });
        connection.onNotification('manager', (data: unknown) => {
            this.outputChannel.debug(`[RET manager] ${JSON.stringify(data)}`);
        });
        connection.listen();
        return session;
    }

    private async configuredSession(): Promise<RetSession> {
        if (!this.retPath || this.disposed) {
            throw new Error('NativeRFinder is not available');
        }
        const session = (this.session ??= this.start(this.retPath));
        while (session.configuring) {
            await session.configuring;
        }
        const workspaceDirectories = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [];
        const arkConfig = vscode.workspace.getConfiguration('ark');
        const condaExecutable = arkConfig.get<string>('conda.path');
        const configuredRPath = arkConfig.get<string>('r.path');
        const executables = configuredRPath && fs.existsSync(configuredRPath) ? [configuredRPath] : undefined;

        const options: ConfigurationOptions = {
            cacheDirectory: this.cacheDirectory,
            workspaceDirectories,
            executables,
            condaExecutable: condaExecutable || undefined,
        };

        const serializedOptions = JSON.stringify(options);
        if (serializedOptions !== session.lastConfiguration) {
            if (session.refresh) {
                // Installation notifications cannot be attributed to a configuration.
                this.close(session);
                return this.configuredSession();
            }
            session.configuring = this.request<void>(session, 'configure', options);
            try {
                await session.configuring;
                session.lastConfiguration = serializedOptions;
            } finally {
                session.configuring = undefined;
            }
        }
        return session;
    }

    private async collectRefreshResults(session: RetSession, batch: RefreshBatch): Promise<void> {
        const started = performance.now();
        let count = 0;
        const incomplete: NativeREnvInfo[] = [];
        const listener = session.connection.onNotification('installation', (data: RetRInstallation) => {
            const item = normalizeNativeREnvInfo(data);
            count++;
            if (count === 1) {
                this.outputChannel.debug(
                    `[NativeRFinder] First installation after ${Math.round(performance.now() - started)}ms`,
                );
            }
            if (item.executable && item.version && item.home) {
                batch.add(item);
            } else {
                incomplete.push(item);
            }
        });
        try {
            const { duration } = await this.request<{ duration: number }>(session, 'refresh', {});
            this.outputChannel.info(
                `[NativeRFinder] Refresh received ${count} installations in ${Math.round(performance.now() - started)}ms (server ${duration}ms)`,
            );
        } finally {
            listener.dispose();
        }
        for (const item of await this.resolveIncompleteEnvironments(session, incomplete)) {
            batch.add(item);
        }
    }

    private async resolveIncompleteEnvironments(
        session: RetSession,
        environments: NativeREnvInfo[],
    ): Promise<NativeREnvInfo[]> {
        const resolvedEnvironments: NativeREnvInfo[] = [];
        for (const environment of environments) {
            if (environment.executable && environment.version && environment.home) {
                resolvedEnvironments.push(environment);
                continue;
            }

            if (!environment.executable) {
                continue;
            }

            try {
                const resolvedEnvironment = await this.request<RetRInstallation>(session, 'resolve', {
                    executable: environment.executable,
                });
                const normalized = normalizeNativeREnvInfo(resolvedEnvironment);
                if (normalized.executable && normalized.version && normalized.home) {
                    resolvedEnvironments.push(normalized);
                }
            } catch (error) {
                if (this.session !== session) {
                    throw error;
                }
                this.outputChannel.warn(`[NativeRFinder] Failed to resolve ${environment.executable}: ${error}`);
            }
        }

        return resolvedEnvironments;
    }
}

let finder: NativeRFinderImpl | undefined;

export function getNativeRFinder(
    extensionPath: string,
    logChannel: vscode.LogOutputChannel,
    context?: vscode.ExtensionContext,
): NativeRFinder {
    if (!finder) {
        const storage = context?.globalStorageUri;
        finder = new NativeRFinderImpl(extensionPath, logChannel, storage && path.join(storage.fsPath, 'ret-cache'));
        if (context) {
            context.subscriptions.push(finder);
        }
    }

    return finder;
}

export async function disposeNativeRFinder(): Promise<void> {
    const previous = finder;
    finder = undefined;
    await previous?.shutdown();
}
