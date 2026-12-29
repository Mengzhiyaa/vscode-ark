import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type {
    BinaryDefinition,
    IBinaryProvider,
    ILanguageContributionServices,
    ILanguageInstallationPickerOptions,
    ILanguageLsp,
    ILanguageLspFactory,
    ILanguageOptionalCapabilityDescriptor,
    ILanguageRuntimeProvider,
    ILanguageRuntimeSession,
    LanguageRuntimeDynState,
    LanguageRuntimeMetadata,
    LanguageRuntimeSessionLocation,
    LanguageRuntimeStartupBehavior,
    LanguageSessionMode,
    IRuntimeSessionMetadata,
    ISupervisorFrameworkApi,
} from './types/supervisor-api';
import { RCommandIds } from './rCommandIds';
import { registerTabCompletion } from './editor/tabCompletion';
import { registerHelpActions } from './services/help/helpActions';
import { registerRCommands } from './commands';
import { RDataEditorProvider, RdsEditorProvider } from './rdata-editor';
import { RPackageManager } from './packages';
import { registerUriHandler } from './uri-handler';
import { setRContexts } from './contexts';
import { setupRTestExplorer } from './testing';
import { R_LANGUAGE_ID } from './languageIds';
import { createJupyterKernelSpec } from './runtime/kernel-spec';
import { RLanguageLsp } from './runtime/lsp';
import { RRuntimeManager } from './runtime-manager';
import { RSessionManager } from './session-manager';
import { quoteRString, RuntimeCodeExecutionModeValue, RuntimeErrorBehaviorValue } from './rExecution';
import {
    deduplicateRInstallations,
    formatRuntimeName,
    getBestRInstallation,
    getConfiguredInstallation,
    getRDiscoveryRootSignature,
    getRRuntimePickerInfo,
    isRRuntimeCacheable,
    promptForRPath,
    rRuntimeDiscoverer,
    resolveRInstallation,
} from './runtime/provider';
import { hasNativeRFinder, setNativeRFinder } from './runtime/provider-ret';
import {
    convertNativeEnvToRInstallation,
    friendlyReason,
    getMetadataExtra,
    isPixiMetadata,
    type PersistedRMetadataExtra,
    RInstallation,
    type RInstallationSource,
} from './runtime/r-installation';
import { getNativeRFinder, type NativeRFinder } from './runtime/native-r-finder';

const RUNTIME_STARTUP_BEHAVIOR = {
    Immediate: 'immediate' as LanguageRuntimeStartupBehavior,
    Implicit: 'implicit' as LanguageRuntimeStartupBehavior,
} as const;

const RUNTIME_SESSION_LOCATION = {
    Workspace: 'workspace' as LanguageRuntimeSessionLocation,
} as const;

function loadDefaultRIconBase64(
    context: vscode.ExtensionContext,
    logChannel?: vscode.LogOutputChannel,
): string | undefined {
    try {
        const iconPath = path.join(context.extensionPath, 'images', 'Rlogo.svg');
        const iconSvg = fs.readFileSync(iconPath, 'utf8');
        return Buffer.from(iconSvg, 'utf8').toString('base64');
    } catch (error) {
        logChannel?.debug(`Unable to load default R icon: ${error}`);
        return undefined;
    }
}

function createRuntimeId(binpath: string, version: string): string {
    const digest = crypto.createHash('sha256');
    digest.update(binpath);
    digest.update(version);
    return digest.digest('hex').substring(0, 32);
}

function getRuntimeDisplayPath(runtimePath: string): string {
    if (process.platform === 'win32') {
        return runtimePath;
    }

    const relativePath = path.relative(os.homedir(), runtimePath);
    if (relativePath === '') {
        return '~';
    }

    return relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)
        ? runtimePath
        : path.join('~', relativePath);
}

function createValidationLogChannel(): vscode.LogOutputChannel {
    const noop = () => undefined;
    const event: vscode.Event<vscode.LogLevel> = () => ({ dispose: noop });

    return {
        name: 'r-metadata-validation',
        logLevel: vscode.LogLevel.Off,
        onDidChangeLogLevel: event,
        trace: noop,
        debug: noop,
        info: noop,
        warn: noop,
        error: noop,
        append: noop,
        appendLine: noop,
        replace: noop,
        clear: noop,
        show: noop,
        hide: noop,
        dispose: noop,
    } as vscode.LogOutputChannel;
}

function refreshInstallationFromProbe(installation: RInstallation, validatedInstallation: RInstallation): void {
    installation.homepath = validatedInstallation.homepath;
    installation.scriptpath = validatedInstallation.scriptpath;
    installation.semVersion = validatedInstallation.semVersion;
    installation.version = validatedInstallation.version;
    installation.arch = validatedInstallation.arch || installation.arch;
    installation.orthogonal = validatedInstallation.orthogonal;
    installation.supported = validatedInstallation.supported;
    installation.usable = validatedInstallation.usable;
    installation.reasonRejected = validatedInstallation.reasonRejected;
    installation.packagerMetadata = validatedInstallation.packagerMetadata ?? installation.packagerMetadata;
    installation.locatorMetadata = validatedInstallation.locatorMetadata ?? installation.locatorMetadata;
    installation.startupCommand = validatedInstallation.startupCommand ?? installation.startupCommand;
    installation.environmentVariables = validatedInstallation.environmentVariables ?? installation.environmentVariables;
    installation.rversionsOverlay = validatedInstallation.rversionsOverlay ?? installation.rversionsOverlay;
    installation.manager = validatedInstallation.manager ?? installation.manager;
    installation.source = installation.source ?? validatedInstallation.source;

    if (installation.retPayload || validatedInstallation.retPayload) {
        installation.retPayload = {
            ...installation.retPayload,
            ...validatedInstallation.retPayload,
            executable: installation.binpath,
            home: installation.homepath,
            version: installation.version,
            scriptPath: installation.scriptpath,
            orthogonal: installation.orthogonal,
            locatorMetadata: installation.locatorMetadata,
            startupCommand: installation.startupCommand,
            environmentVariables: installation.environmentVariables,
            rversionsOverlay: installation.rversionsOverlay,
            manager: installation.manager,
        };
    }
}

function normalizeRuntimeSource(source: LanguageRuntimeMetadata['runtimeSource']): RInstallationSource {
    return source === 'configured' ||
        source === 'conda' ||
        source === 'path' ||
        source === 'system' ||
        source === 'pixi'
        ? source
        : 'system';
}

function getStoredCurrent(
    metadata: LanguageRuntimeMetadata,
    extraRuntimeData: PersistedRMetadataExtra | undefined,
): boolean {
    return extraRuntimeData?.current ?? metadata.startupBehavior === RUNTIME_STARTUP_BEHAVIOR.Immediate;
}

function getSourceFromStoredMetadata(
    installation: Pick<RInstallation, 'packagerMetadata'>,
    fallbackSource: RInstallationSource,
): RInstallationSource {
    if (fallbackSource === 'configured' || !installation.packagerMetadata) {
        return fallbackSource;
    }

    if (isPixiMetadata(installation.packagerMetadata)) {
        return 'pixi';
    }

    return installation.packagerMetadata.kind === 'conda' ? 'conda' : fallbackSource;
}

function restoreRetInstallationFromMetadata(
    metadata: LanguageRuntimeMetadata,
    extraRuntimeData: PersistedRMetadataExtra,
    normalizedSource: RInstallationSource,
): RInstallation | undefined {
    if (!extraRuntimeData.retPayload) {
        return undefined;
    }

    const restored = convertNativeEnvToRInstallation(extraRuntimeData.retPayload);
    if (!restored) {
        return undefined;
    }

    restored.current = getStoredCurrent(metadata, extraRuntimeData);
    restored.default = extraRuntimeData.default ?? restored.default;
    restored.source = getSourceFromStoredMetadata(restored, normalizedSource);
    restored.reasonDiscovered = extraRuntimeData.reasonDiscovered ?? restored.reasonDiscovered;
    return restored;
}

function restoreBasicInstallationFromMetadata(
    metadata: LanguageRuntimeMetadata,
    extraRuntimeData: PersistedRMetadataExtra,
    normalizedSource: RInstallationSource,
): RInstallation | undefined {
    const homepath = extraRuntimeData.homepath;
    if (!homepath) {
        return undefined;
    }

    const restored = new RInstallation({
        binpath: extraRuntimeData.binpath ?? metadata.runtimePath,
        homepath,
        version: metadata.languageVersion,
        arch: extraRuntimeData.arch,
        current: getStoredCurrent(metadata, extraRuntimeData),
        source: normalizedSource,
        reasonDiscovered: extraRuntimeData.reasonDiscovered ?? null,
        scriptPath: extraRuntimeData.scriptpath,
    });
    restored.default = extraRuntimeData.default ?? restored.default;
    return restored;
}

export function restoreRInstallationFromMetadata(metadata: LanguageRuntimeMetadata): RInstallation | undefined {
    const extraRuntimeData = metadata.extraRuntimeData as PersistedRMetadataExtra | undefined;
    const normalizedSource = normalizeRuntimeSource(metadata.runtimeSource);

    if (extraRuntimeData) {
        const restored = restoreRetInstallationFromMetadata(metadata, extraRuntimeData, normalizedSource);
        if (restored) {
            return restored;
        }
    }

    return restoreBasicInstallationFromMetadata(metadata, extraRuntimeData ?? {}, normalizedSource);
}

export class RLanguageLspFactory implements ILanguageLspFactory {
    readonly languageId = R_LANGUAGE_ID;

    constructor(private readonly _languageLogChannel?: vscode.LogOutputChannel) {}

    create(
        runtimeMetadata: LanguageRuntimeMetadata,
        sessionMetadata: IRuntimeSessionMetadata,
        dynState: LanguageRuntimeDynState,
        logChannel: vscode.LogOutputChannel,
    ): ILanguageLsp {
        return new RLanguageLsp(
            runtimeMetadata.languageVersion,
            sessionMetadata,
            dynState,
            this._languageLogChannel ?? logChannel,
        );
    }
}

export class RLanguageRuntimeProvider implements ILanguageRuntimeProvider<RInstallation> {
    readonly extensionId = 'mengzhiya.vscode-ark';
    readonly languageId = R_LANGUAGE_ID;
    readonly languageName = 'R';
    readonly lspFactory: RLanguageLspFactory;
    readonly workspaceRecommendationBehavior = RUNTIME_STARTUP_BEHAVIOR.Immediate;
    private readonly _discovered = new vscode.EventEmitter<RInstallation>();
    readonly onDidDiscoverInstallation = this._discovered.event;
    private readonly _removed = new vscode.EventEmitter<{ runtimeId: string }>();
    readonly onDidRemoveRuntime = this._removed.event;

    constructor(
        private readonly _extensionContext: vscode.ExtensionContext,
        private readonly _languageLogChannel?: vscode.LogOutputChannel,
    ) {
        this.lspFactory = new RLanguageLspFactory(_languageLogChannel);
    }

    /**
     * Initializes the NativeRFinder for RET-based discovery.
     * Must be called once with the extension context to wire up RET.
     */
    initializeNativeDiscovery(context: vscode.ExtensionContext, logChannel: vscode.LogOutputChannel): void {
        const languageLogChannel = this._languageLogChannel ?? logChannel;
        const finder = getNativeRFinder(context.extensionPath, languageLogChannel, context);
        setNativeRFinder(finder);
        context.subscriptions.push(this._discovered, this._removed);
        if (finder.available) {
            context.subscriptions.push(this.watchWorkspacePixi(finder, languageLogChannel));
            languageLogChannel.info('[R] Native R Environment Tools (RET) discovery initialized');
        } else {
            languageLogChannel.info('[R] RET binary not available; automatic discovery disabled');
        }
    }

    /** Workspace Pixi environments are intentionally absent from the global discovery cache. */
    watchWorkspacePixi(
        finder: Pick<NativeRFinder, 'find'>,
        log: vscode.LogOutputChannel,
        workspace: Pick<
            typeof vscode.workspace,
            'isTrusted' | 'workspaceFolders' | 'onDidGrantWorkspaceTrust' | 'onDidChangeWorkspaceFolders'
        > = vscode.workspace,
    ): vscode.Disposable {
        const folders = new Map<string, Set<string>>();
        const scan = async (folder: vscode.WorkspaceFolder) => {
            const root = folder.uri.fsPath;
            if (!workspace.isTrusted || folders.has(root)) {
                return;
            }
            const ids = new Set<string>();
            folders.set(root, ids);
            const envs = path.join(root, '.pixi', 'envs');
            try {
                if (!(await fs.promises.stat(envs)).isDirectory() || folders.get(root) !== ids) {
                    return;
                }
                const environments = await finder.find(envs);
                if (folders.get(root) !== ids) {
                    return;
                }
                const installations = environments
                    .map(convertNativeEnvToRInstallation)
                    .filter((item): item is RInstallation => !!item?.usable && item.source === 'pixi');
                for (const installation of deduplicateRInstallations(installations)) {
                    if (installation.default) {
                        installation.current = true;
                        installation.source = 'configured';
                    }
                    ids.add(createRuntimeId(installation.binpath, installation.version));
                    this._discovered.fire(installation);
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                    log.warn(`[R] Pixi discovery failed for ${root}: ${error}`);
                }
            }
        };
        const scanAll = () => workspace.workspaceFolders?.forEach((folder) => void scan(folder));
        const listeners = vscode.Disposable.from(
            workspace.onDidGrantWorkspaceTrust(scanAll),
            workspace.onDidChangeWorkspaceFolders(({ removed, added }) => {
                for (const folder of removed) {
                    const ids = folders.get(folder.uri.fsPath);
                    folders.delete(folder.uri.fsPath);
                    ids?.forEach((runtimeId) => this._removed.fire({ runtimeId }));
                }
                added.forEach((folder) => void scan(folder));
            }),
            new vscode.Disposable(() => folders.clear()),
        );
        scanAll();
        return listeners;
    }

    private _toRuntimeMetadata(
        installation: RInstallation,
        logChannel?: vscode.LogOutputChannel,
    ): LanguageRuntimeMetadata {
        return {
            runtimeId: createRuntimeId(installation.binpath, installation.version),
            extensionId: this.extensionId,
            runtimeName: this.formatRuntimeName(installation),
            runtimeShortName: installation.version,
            runtimePath: installation.binpath,
            runtimeDisplayPath: getRuntimeDisplayPath(installation.binpath),
            runtimeVersion: '0.0.1',
            runtimeSource: installation.source,
            languageId: this.languageId,
            languageName: this.languageName,
            languageVersion: installation.version,
            base64EncodedIconSvg: loadDefaultRIconBase64(this._extensionContext, logChannel),
            startupBehavior: RUNTIME_STARTUP_BEHAVIOR.Implicit,
            sessionLocation: RUNTIME_SESSION_LOCATION.Workspace,
            cacheable: isRRuntimeCacheable(installation),
            workspacePinned: installation.source === 'configured',
            extraRuntimeData: getMetadataExtra(installation),
        };
    }

    discoverInstallations(logChannel: vscode.LogOutputChannel): AsyncGenerator<RInstallation> {
        return rRuntimeDiscoverer(this._languageLogChannel ?? logChannel);
    }

    resolveInitialInstallation(logChannel: vscode.LogOutputChannel): Promise<RInstallation | undefined> {
        return getBestRInstallation(this._languageLogChannel ?? logChannel);
    }

    promptForInstallation(
        logChannel: vscode.LogOutputChannel,
        options: ILanguageInstallationPickerOptions = {},
    ): Promise<RInstallation | undefined> {
        return promptForRPath(this._languageLogChannel ?? logChannel, {
            forcePick: options.forcePick,
            allowBrowse: options.allowBrowse,
            persistSelection: options.persistSelection,
            preselectBinPath: options.preselectRuntimePath,
            title: options.title,
            placeHolder: options.placeHolder,
        });
    }

    formatRuntimeName(installation: RInstallation): string {
        return formatRuntimeName(installation);
    }

    getRuntimePickerInfo(installation: RInstallation) {
        return getRRuntimePickerInfo(installation);
    }

    getRuntimeIconPath(_installation: RInstallation): vscode.IconPath | undefined {
        return vscode.Uri.joinPath(this._extensionContext.extensionUri, 'images', 'Rlogo.svg');
    }

    getRuntimePath(installation: RInstallation): string {
        return installation.binpath;
    }

    getRuntimeSource(installation: RInstallation): string {
        return installation.source;
    }

    createRuntimeMetadata(
        _context: vscode.ExtensionContext,
        installation: RInstallation,
        logChannel: vscode.LogOutputChannel,
    ): LanguageRuntimeMetadata {
        return this._toRuntimeMetadata(installation, this._languageLogChannel ?? logChannel);
    }

    createKernelSpec(
        _context: vscode.ExtensionContext,
        installation: RInstallation,
        sessionMode: LanguageSessionMode,
        logChannel: vscode.LogOutputChannel,
    ) {
        return createJupyterKernelSpec(
            this._extensionContext,
            installation,
            sessionMode,
            this._languageLogChannel ?? logChannel,
        );
    }

    async setWorkingDirectory(session: ILanguageRuntimeSession, workingDirectory: string): Promise<void> {
        await session.executeAndWait(`setwd(${quoteRString(workingDirectory)})`, {
            mode: RuntimeCodeExecutionModeValue.Silent,
            errorBehavior: RuntimeErrorBehaviorValue.Stop,
            attribution: { source: 'ark.supervisor.setWorkingDirectory' },
        });
    }

    restoreInstallationFromMetadata(metadata: LanguageRuntimeMetadata): RInstallation | undefined {
        return restoreRInstallationFromMetadata(metadata);
    }

    async validateMetadata(metadata: LanguageRuntimeMetadata): Promise<LanguageRuntimeMetadata> {
        const installation = restoreRInstallationFromMetadata(metadata);
        if (!installation) {
            throw new Error('R metadata is missing installation information');
        }

        if (!fs.existsSync(installation.binpath)) {
            throw new Error(`R binary does not exist: ${installation.binpath}`);
        }

        if (!fs.existsSync(installation.homepath)) {
            throw new Error(`R home does not exist: ${installation.homepath}`);
        }

        const validatedInstallation = await resolveRInstallation(installation.binpath, createValidationLogChannel());
        if (!validatedInstallation) {
            throw new Error(`R installation at ${installation.binpath} is not a valid R installation`);
        }

        if (!validatedInstallation.usable) {
            throw new Error(
                `R installation at ${installation.binpath} is not usable. Reason: ${friendlyReason(validatedInstallation.reasonRejected)}`,
            );
        }

        refreshInstallationFromProbe(installation, validatedInstallation);
        return this._toRuntimeMetadata(installation);
    }

    async pinnedWorkspaceRuntime(): Promise<LanguageRuntimeMetadata | undefined> {
        const log = this._languageLogChannel ?? createValidationLogChannel();
        const installation = await getConfiguredInstallation(log);
        return installation && this._toRuntimeMetadata(installation, log);
    }

    async shouldRecommendForWorkspace(): Promise<boolean> {
        const globs = ['**/*.R', '**/*.Rmd', '.Rprofile', 'renv.lock', '.Rbuildignore', '.Renviron', '*.Rproj'];

        const glob = `{${globs.join(',')}}`;
        const cancellation = new vscode.CancellationTokenSource();
        const timer = setTimeout(() => cancellation.cancel(), 2000);
        try {
            const exclude = '**/{node_modules,.git,.pixi,.venv,venv,.virtualenv,renv,.Rproj.user}/**';
            const files = await vscode.workspace.findFiles(glob, exclude, 1, cancellation.token);
            return files.length > 0;
        } catch (error) {
            if (cancellation.token.isCancellationRequested) {
                return false;
            }
            throw error;
        } finally {
            clearTimeout(timer);
            cancellation.dispose();
        }
    }

    // Installing R in an existing Conda environment can leave every system root
    // unchanged. RET refreshes the inventory and reuses its own probe cache.
    get alwaysRediscover(): boolean {
        return hasNativeRFinder();
    }

    getDiscoveryRootSignature() {
        return getRDiscoveryRootSignature();
    }

    getSessionIdPrefix(): string {
        return 'r';
    }
}

export class RBinaryProvider implements IBinaryProvider {
    constructor(private readonly _extensionContext: vscode.ExtensionContext) {}

    getBinaryDefinitions(): Readonly<Record<string, BinaryDefinition>> {
        const arkVersion = this._extensionContext.extension.packageJSON?.positron?.binaryDependencies?.ark;
        if (typeof arkVersion !== 'string' || !arkVersion) {
            throw new Error('Missing positron.binaryDependencies.ark in vscode-ark package.json');
        }

        const retVersion = this._extensionContext.extension.packageJSON?.positron?.binaryDependencies?.ret;

        const defs: Record<string, BinaryDefinition> = {
            ark: {
                repo: 'posit-dev/positron-ark',
                version: arkVersion,
                reportedVersion: toArkReportedVersion(arkVersion),
                binaryName: process.platform === 'win32' ? 'ark.exe' : 'ark',
                archivePattern: (version, platform) => {
                    const assetVersion = version.replace(/^ark-/, '');
                    return `ark-${assetVersion}-${platform}.zip`;
                },
                archiveType: 'zip',
                installDir: path.join(this._extensionContext.extensionPath, 'resources', 'ark'),
            },
        };

        // A Windows host can run R of either supported architecture. Keep both
        // kernels available so selection follows R rather than the extension host.
        if (process.platform === 'win32') {
            for (const arch of ['x64', 'arm64']) {
                const platform = `windows-${arch}`;
                const definition = {
                    ...defs.ark,
                    installDir: path.join(this._extensionContext.extensionPath, 'resources', 'ark', platform),
                    platformOverride: () => platform,
                };
                const key = arch === process.arch ? 'ark' : `ark-${platform}`;
                defs[key] = definition;
            }
        }

        if (typeof retVersion === 'string' && retVersion) {
            defs.ret = {
                repo: 'Mengzhiyaa/r-environment-tools',
                version: retVersion,
                reportedVersion: retVersion.replace(/^v/, ''),
                binaryName: process.platform === 'win32' ? 'ret.exe' : 'ret',
                archivePattern: (version, platform) => `ret-${version}-${platform}.tar.gz`,
                archiveType: 'tar.gz',
                installDir: path.join(this._extensionContext.extensionPath, 'resources', 'ret'),
            };
        }

        return defs;
    }
}

function toArkReportedVersion(releaseVersion: string): string {
    const match = releaseVersion.match(/^ark-(\d+\.\d+\.\d+)-(\d+)-([0-9a-f]+)$/i);
    if (!match) {
        return releaseVersion.replace(/^ark-/, '');
    }

    return `${match[1]}+${match[2]}.${match[3]}`;
}

export class RLanguageContribution {
    readonly runtimeProvider: RLanguageRuntimeProvider;
    readonly binaryProvider: RBinaryProvider;
    private _runtimeSessionManager: RRuntimeManager | undefined;

    constructor(
        private readonly _extensionContext: vscode.ExtensionContext,
        private readonly _api: ISupervisorFrameworkApi,
        private readonly _languageLogChannel?: vscode.LogOutputChannel,
    ) {
        this.runtimeProvider = new RLanguageRuntimeProvider(_extensionContext, _languageLogChannel);
        this.binaryProvider = new RBinaryProvider(_extensionContext);
    }

    getRuntimeSessionManager(
        logChannel: vscode.LogOutputChannel = this._languageLogChannel ?? this._api.services.logChannel,
    ): RRuntimeManager {
        this._runtimeSessionManager ??= new RRuntimeManager(
            this._extensionContext,
            this._api,
            this.runtimeProvider,
            logChannel,
        );
        return this._runtimeSessionManager;
    }

    getOptionalCapabilities(): readonly ILanguageOptionalCapabilityDescriptor[] {
        const services = (value: unknown): ILanguageContributionServices => {
            const contributionServices = value as ILanguageContributionServices;
            return {
                ...contributionServices,
                logChannel: this._languageLogChannel ?? contributionServices.logChannel,
            };
        };
        return [
            {
                id: 'r.sessionActions',
                revision: 1,
                kind: 'commands',
                activate: ({ services: value }) => this.registerSessionActions(services(value)),
            },
            {
                id: 'r.contexts',
                revision: 1,
                kind: 'commands',
                activate: () => setRContexts(),
            },
            {
                id: 'r.testExplorer',
                revision: 1,
                kind: 'testExplorer',
                dependencies: ['r.contexts'],
                activate: async ({ services: value }) => {
                    const disposable = await setupRTestExplorer(this._extensionContext, services(value));
                    return disposable ? [disposable] : [];
                },
            },
            {
                id: 'r.packages',
                revision: 1,
                kind: 'packageManager',
                activate: ({ services: value }) => this.registerPackageManager(services(value)),
            },
            {
                id: 'r.help',
                revision: 1,
                kind: 'help',
                activate: ({ services: value }) =>
                    registerHelpActions(
                        this.runtimeProvider.languageId,
                        this.runtimeProvider.languageName,
                        services(value),
                    ),
            },
            {
                id: 'r.commands',
                revision: 1,
                kind: 'commands',
                activate: ({ services: value }) => this.registerCommands(services(value)),
            },
            {
                id: 'r.dataEditors',
                revision: 1,
                kind: 'dataExplorer',
                activate: ({ services: value }) => this.registerDataEditors(services(value)),
            },
        ];
    }

    private registerSessionActions(services: ILanguageContributionServices): vscode.Disposable {
        return new RSessionManager(
            this._extensionContext,
            services.runtimeSessionService,
            services.positronConsoleService,
            services.logChannel,
        );
    }

    private registerPackageManager(services: ILanguageContributionServices): vscode.Disposable {
        return services.positronPackagesService.registerPackageManagerProvider({
            languageId: this.runtimeProvider.languageId,
            createPackageManager: (session) => new RPackageManager(session, services),
        });
    }

    private registerCommands(services: ILanguageContributionServices): vscode.Disposable[] {
        return [
            registerTabCompletion(),
            ...registerRCommands(this._extensionContext, services),
            registerUriHandler(services),
            vscode.commands.registerCommand('positron.reticulate.isAutoEnabled', () => {
                return false;
            }),
            vscode.commands.registerCommand('positron.reticulate.setAutoEnabled', async () => {
                return null;
            }),
            vscode.commands.registerCommand('positron.reticulate.resetAutoEnabled', async () => {
                return null;
            }),
            vscode.commands.registerCommand(RCommandIds.startConsole, async () => {
                try {
                    // Match Positron: reveal the console so runtime startup is visible,
                    // but preserve editor focus unless a caller explicitly requests input focus.
                    await services.positronConsoleService.revealConsole(true);

                    const preferredRuntime = services.runtimeStartupService.getPreferredRuntime(R_LANGUAGE_ID);
                    if (preferredRuntime) {
                        await this._api.startRuntime(preferredRuntime, 'positron.r.startConsole command', true);
                        return;
                    }

                    const installation = await services.runtimeSessionService.selectInstallation<RInstallation>(
                        R_LANGUAGE_ID,
                        {
                            allowBrowse: true,
                            persistSelection: true,
                            title: 'Start R Console',
                            placeHolder: 'Select R installation to start',
                        },
                    );
                    if (!installation) {
                        return;
                    }

                    const runtimeMetadata = this.runtimeProvider.createRuntimeMetadata(
                        this._extensionContext,
                        installation,
                        services.logChannel,
                    );
                    await this._api.startRuntime(runtimeMetadata, 'positron.r.startConsole command', true);
                } catch (error) {
                    services.logChannel.error(`[R] Failed to start console session: ${error}`);
                    vscode.window.showErrorMessage(`Failed to start R session: ${error}`);
                }
            }),
            vscode.commands.registerCommand(RCommandIds.restartKernel, async () => {
                const session = services.runtimeSessionService.foregroundSession;
                if (!session || session.runtimeMetadata.languageId !== R_LANGUAGE_ID) {
                    vscode.window.showWarningMessage('No active R session');
                    return;
                }

                await services.runtimeSessionService.restartSession(
                    session.sessionId,
                    'positron.r.restartKernel command',
                );
            }),
            vscode.commands.registerCommand(RCommandIds.selectRPath, async () => {
                const activeSession = services.runtimeSessionService.activeSession;
                const installation = await services.runtimeSessionService.selectInstallation<RInstallation>(
                    R_LANGUAGE_ID,
                    {
                        forcePick: true,
                        allowBrowse: true,
                        persistSelection: true,
                        preselectRuntimePath:
                            activeSession?.runtimeMetadata.languageId === R_LANGUAGE_ID
                                ? activeSession.runtimeMetadata.runtimePath
                                : undefined,
                        title: 'Select R Installation',
                        placeHolder: 'Select R installation to use',
                    },
                );
                if (installation) {
                    vscode.window.showInformationMessage(
                        `Using ${this.runtimeProvider.formatRuntimeName(installation)} at ${this.runtimeProvider.getRuntimePath(installation)}`,
                    );
                }
            }),
            vscode.commands.registerCommand(RCommandIds.runCurrentStatement, async () => {
                return vscode.commands.executeCommand('supervisor.console.executeCode');
            }),
            vscode.commands.registerCommand(RCommandIds.insertAssignmentOperator, async () => {
                const editor = vscode.window.activeTextEditor;
                if (!editor || editor.document.languageId !== R_LANGUAGE_ID) {
                    return;
                }

                await editor.edit((editBuilder) => {
                    for (const selection of editor.selections) {
                        editBuilder.replace(selection, ' <- ');
                    }
                });
            }),
            vscode.commands.registerCommand(RCommandIds.insertPipeOperator, async () => {
                const editor = vscode.window.activeTextEditor;
                if (!editor || editor.document.languageId !== R_LANGUAGE_ID) {
                    return;
                }

                await editor.edit((editBuilder) => {
                    for (const selection of editor.selections) {
                        editBuilder.replace(selection, ' |> ');
                    }
                });
            }),
        ];
    }

    private registerDataEditors(services: ILanguageContributionServices): vscode.Disposable[] {
        return [RDataEditorProvider.register(services), RdsEditorProvider.register(services)];
    }
}
