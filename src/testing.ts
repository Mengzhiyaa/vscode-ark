import * as path from 'path';
import * as vscode from 'vscode';
import type { ILanguageContributionServices } from './types/supervisor-api';
import {
    executeRCode,
    getActiveRSession,
    quoteRString,
    RuntimeCodeExecutionModeValue,
    RuntimeErrorBehaviorValue,
} from './rExecution';
import { detectRPackage, refreshRTestthatContexts, TESTTHAT_TEST_FILE_GLOB } from './contexts';

interface TestItemData {
    uri: vscode.Uri;
    packageRoot: vscode.Uri;
}

interface RTestController extends vscode.Disposable {
    discover(): Promise<void>;
}

export async function setupRTestExplorer(
    _context: vscode.ExtensionContext,
    services: ILanguageContributionServices,
): Promise<vscode.Disposable> {
    let active: RTestController | undefined;
    let activeRoot: string | undefined;
    let disposed = false;
    let refreshQueue: Promise<void> = Promise.resolve();

    const refresh = async () => {
        const enabled = isRTestingEnabled() && (await detectRPackage());
        if (disposed) {
            return;
        }
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (!enabled || !root || root.scheme !== 'file') {
            active?.dispose();
            active = undefined;
            activeRoot = undefined;
            await refreshRTestthatContexts(false);
            return;
        }
        if (!active || activeRoot !== root.toString()) {
            active?.dispose();
            active = createRTestController(root, services);
            activeRoot = root.toString();
        }
        await active.discover();
    };
    const scheduleRefresh = () => {
        refreshQueue = refreshQueue.catch(() => {}).then(refresh);
        return refreshQueue;
    };
    const didChange = () => {
        void scheduleRefresh().catch((error) => {
            services.logChannel.warn(`[R Tests] Failed to refresh Test Explorer: ${error}`);
        });
    };

    // Keep these listeners alive while disabled or outside an R package so a
    // settings change or a newly created DESCRIPTION can enable discovery.
    const watcher = vscode.workspace.createFileSystemWatcher(`{**/DESCRIPTION,${TESTTHAT_TEST_FILE_GLOB}}`);
    const subscriptions = [
        watcher,
        watcher.onDidCreate(didChange),
        watcher.onDidDelete(didChange),
        watcher.onDidChange(didChange),
        vscode.workspace.onDidChangeWorkspaceFolders(didChange),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('ark.r.testing')) {
                didChange();
            }
        }),
    ];
    const disposable = new vscode.Disposable(() => {
        disposed = true;
        subscriptions.forEach((subscription) => subscription.dispose());
        active?.dispose();
        active = undefined;
    });
    try {
        await scheduleRefresh();
        return disposable;
    } catch (error) {
        disposable.dispose();
        throw error;
    }
}

function createRTestController(packageRoot: vscode.Uri, services: ILanguageContributionServices): RTestController {
    const controller = vscode.tests.createTestController('rPackageTests', 'R Package Test Explorer');
    const itemData = new WeakMap<vscode.TestItem, TestItemData>();
    const activeRuns = new Set<vscode.CancellationTokenSource>();
    let disposed = false;

    const discover = async () => {
        const files = await vscode.workspace.findFiles(
            new vscode.RelativePattern(packageRoot, 'tests/testthat/test*.[Rr]'),
            '**/node_modules/**',
        );
        if (disposed) {
            return;
        }
        controller.items.replace([]);
        for (const file of files) {
            const item = controller.createTestItem(file.toString(), path.basename(file.fsPath), file);
            itemData.set(item, {
                uri: file,
                packageRoot,
            });
            controller.items.add(item);
        }
        await refreshRTestthatContexts(true);
    };

    controller.resolveHandler = async () => {
        await discover();
    };

    controller.createRunProfile(
        'Run',
        vscode.TestRunProfileKind.Run,
        async (request, requestToken) => {
            if (disposed) {
                return;
            }
            const cancellation = new vscode.CancellationTokenSource();
            activeRuns.add(cancellation);
            const subscription = requestToken.onCancellationRequested(() => cancellation.cancel());
            if (requestToken.isCancellationRequested) {
                cancellation.cancel();
            }
            const token = cancellation.token;
            const run = controller.createTestRun(request);
            const queue: vscode.TestItem[] = [];

            if (request.include?.length) {
                queue.push(...request.include);
            } else {
                controller.items.forEach((item) => queue.push(item));
            }

            const excluded = new Set(request.exclude?.map((item) => item.id));
            const included = queue.filter((item) => !excluded.has(item.id));
            included.forEach((item) => run.enqueued(item));

            try {
                for (const item of included) {
                    if (token.isCancellationRequested) {
                        run.skipped(item);
                        continue;
                    }

                    const data = itemData.get(item);
                    if (!data) {
                        run.skipped(item);
                        continue;
                    }

                    run.started(item);
                    const started = Date.now();
                    try {
                        let session = getActiveRSession(services);
                        if (!session) {
                            // Preserve console auto-start, then wait on the actual test execution.
                            const sessionId = await executeRCode(services, 'invisible(NULL)', {
                                focus: false,
                                source: 'r.testthat',
                                mode: RuntimeCodeExecutionModeValue.NonInteractive,
                                waitForCompletion: true,
                            });
                            session = services.runtimeSessionService.activeSessions.find(
                                (candidate) => candidate.sessionId === sessionId,
                            );
                        }
                        if (!session) {
                            throw new Error('No R session is available to run package tests.');
                        }
                        if (token.isCancellationRequested) {
                            run.skipped(item);
                            continue;
                        }
                        await session.executeAndWait(
                            testFileCode(data),
                            {
                                mode: RuntimeCodeExecutionModeValue.NonInteractive,
                                errorBehavior: RuntimeErrorBehaviorValue.Stop,
                                attribution: { source: 'r.testthat', fileUri: data.uri },
                            },
                            token,
                        );
                        run.passed(item, Date.now() - started);
                    } catch (error) {
                        if (token.isCancellationRequested || error instanceof vscode.CancellationError) {
                            run.skipped(item);
                        } else {
                            run.failed(
                                item,
                                new vscode.TestMessage(error instanceof Error ? error.message : String(error)),
                                Date.now() - started,
                            );
                        }
                    }
                }
            } finally {
                run.end();
                subscription.dispose();
                activeRuns.delete(cancellation);
                cancellation.dispose();
            }
        },
        true,
    );

    return {
        discover,
        dispose: () => {
            disposed = true;
            activeRuns.forEach((cancellation) => cancellation.cancel());
            controller.dispose();
        },
    };
}

function isRTestingEnabled(): boolean {
    return vscode.workspace.getConfiguration('ark.r').get<boolean>('testing', true);
}

function testFileCode(data: TestItemData): string {
    const filePath = quoteRString(data.uri.fsPath);
    const packageRoot = quoteRString(data.packageRoot.fsPath);

    // Launch from R so the child inherits the selected session's activated
    // environment and library paths, without borrowing its loaded package objects.
    return [
        'if (!requireNamespace("devtools", quietly = TRUE) || !requireNamespace("callr", quietly = TRUE)) {',
        '  stop("Packages devtools and callr are required to run package tests.")',
        '}',
        'if (utils::packageVersion("devtools") < "2.4.0") stop("devtools >= 2.4.0 is required.")',
        'callr::r(function(package_root, test_file) {',
        '  setwd(package_root)',
        '  devtools::test_active_file(test_file, stop_on_failure = TRUE)',
        '  invisible(NULL)',
        `}, args = list(package_root = ${packageRoot}, test_file = ${filePath}),`,
        '   libpath = .libPaths(), show = TRUE, spinner = FALSE, user_profile = FALSE)',
    ].join('\n');
}
