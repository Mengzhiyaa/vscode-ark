import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import type { ILanguageContributionServices } from './types/supervisor-api';
import {
    executeRCode,
    getActiveRSession,
    RuntimeCodeExecutionModeValue,
    RuntimeErrorBehaviorValue,
} from './rExecution';

const CORE_PACKAGES = new Set(['utils', 'base', 'stats']);
const TRUSTED_PACKAGES = new Set(['testthat', 'rlang', 'devtools', 'usethis', 'pkgload', 'pkgdown']);

async function handleRCode(services: ILanguageContributionServices, code: string): Promise<void> {
    // Match cli's restricted package::function(args) form. Nested calls and
    // multiple statements must always be reviewed and run manually.
    const match = /^(?<package>\w+)::(?<function>\w+)\([^();]*\)$/.exec(code);
    const packageName = match?.groups?.package;
    const session = getActiveRSession(services);
    let canRun = !!packageName && !CORE_PACKAGES.has(packageName) && TRUSTED_PACKAGES.has(packageName);

    if (session && packageName && !CORE_PACKAGES.has(packageName) && !canRun) {
        try {
            canRun = (await session.callMethod('isPackageAttached', packageName)) === true;
        } catch (error) {
            services.logChannel.warn(`[R URI] Failed to check attached package '${packageName}': ${error}`);
        }
    }

    if (session && canRun) {
        // Use the session whose attached packages were checked, even if the
        // foreground session changed while the RPC was in flight.
        await session.execute(
            code,
            randomUUID(),
            RuntimeCodeExecutionModeValue.Transient,
            RuntimeErrorBehaviorValue.Continue,
            { source: 'r.uri.run' },
        );
        await services.positronConsoleService.focusConsole();
        return;
    }

    const copy = 'Copy Code';
    const choice = await vscode.window.showInformationMessage(
        'Review and run this code manually if you trust the hyperlink source.',
        { modal: true, detail: code },
        copy,
    );
    if (choice === copy) {
        await vscode.env.clipboard.writeText(code);
    }
}

export function registerUriHandler(services: ILanguageContributionServices): vscode.Disposable {
    return vscode.window.registerUriHandler({
        handleUri: async (uri) => {
            if (uri.path !== '/cli') {
                return;
            }

            const command = new URLSearchParams(uri.query).get('command');
            const match = command?.match(/^(x-r-(help|run|vignette)):(.+)$/);
            if (!match) {
                return;
            }

            const kind = match[1];
            // URLSearchParams has already decoded the query value.
            const payload = match[3];

            if (kind === 'x-r-help') {
                await services.positronHelpService.showHelpTopic('r', payload);
                return;
            }

            if (kind === 'x-r-vignette') {
                await executeRCode(services, `utils::vignette(${JSON.stringify(payload)})`, {
                    focus: true,
                    source: 'r.uri.vignette',
                });
                return;
            }

            await handleRCode(services, payload);
        },
    });
}
