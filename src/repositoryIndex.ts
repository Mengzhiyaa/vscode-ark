import { execFile } from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';
import type { PersistedRMetadataExtra } from './runtime/r-installation';
import type { ILanguageRuntimeSession } from './types/supervisor-api';

// Keep this probe local. Only the short-lived helper contacts repositories.
const sessionOptions = `local({
    repos <- getOption("repos")
    net <- Sys.getenv(c("http_proxy", "https_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY",
                        "NO_PROXY", "CURL_CA_BUNDLE", "SSL_CERT_FILE", "SSL_CERT_DIR"))
    list(repos = unname(as.list(repos)), names = unname(as.list(names(repos))),
         libraries = unname(as.list(.libPaths())), type = getOption("pkgType"),
         method = getOption("download.file.method", "auto"), agent = getOption("HTTPUserAgent", ""),
         renv = "renv" %in% loadedNamespaces() && !is.null(renv::project()),
         network = as.list(net[nzchar(net)]))
})`;

interface RepositoryOptions {
    repos: string[] | null;
    names: string[] | null;
    libraries: string[];
    type: string;
    method: string;
    agent: string;
    renv: boolean;
    network: Record<string, string> | null;
}

interface Lookup {
    allowPak: boolean;
    controller: AbortController;
    expires: number;
    packages: Promise<Map<string, string>>;
}

function vector(values: string[] | null): string {
    // Ark serializes empty R lists as JSON null.
    if (!values?.length) {
        return 'NULL';
    }
    return `c(${values.map(value => JSON.stringify(value)).join(', ')})`;
}

function helperCode(options: RepositoryOptions, allowPak: boolean): string {
    return `
.libPaths(${vector(options.libraries)})
repos <- ${vector(options.repos)}
names(repos) <- ${vector(options.names)}
options(repos = repos, download.file.method = ${JSON.stringify(options.method)},
        HTTPUserAgent = ${JSON.stringify(options.agent)}, timeout = 30L)
if (${allowPak && !options.renv ? 'TRUE' : 'FALSE'} && requireNamespace("pak", quietly = TRUE)) {
    repos <- tryCatch(pak::repo_get()$url, error = function(e) repos)
}
repos <- repos[!is.na(repos) & nzchar(repos) & repos != "@CRAN@"]
if (length(repos)) {
    type <- ${JSON.stringify(options.type)}
    if (type == "both") type <- .Platform$pkgType
    index <- utils::available.packages(repos = repos, type = type)
    writeLines(paste0("package=", index[, "Package"]))
}
`;
}

export class RRepositoryIndex {
    private lookup?: Lookup;

    constructor(
        private readonly session: ILanguageRuntimeSession,
        private readonly log: vscode.LogOutputChannel,
    ) {}

    reset(): void {
        this.lookup?.controller.abort();
        this.lookup = undefined;
    }

    async find(name: string, allowPak: boolean, token?: vscode.CancellationToken): Promise<string | undefined> {
        if (token?.isCancellationRequested) {
            throw new vscode.CancellationError();
        }
        if (!this.lookup || this.lookup.expires <= Date.now() || this.lookup.allowPak !== allowPak) {
            this.reset();
            const controller = new AbortController();
            const lookup: Lookup = {
                allowPak,
                controller,
                expires: Infinity,
                packages: this.fetch(allowPak, controller.signal).catch(() => {
                    // Do not log the helper's command or stderr, which can contain private repository URLs.
                    if (!controller.signal.aborted) {
                        this.log.warn('[R Packages] Repository lookup failed. Skipping install suggestions.');
                    }
                    return new Map<string, string>();
                }),
            };
            this.lookup = lookup;
            void lookup.packages.then(packages => {
                lookup.expires = Date.now() + (packages.size ? 60 : 5) * 60_000;
            });
        }

        const lookup = this.lookup;
        // Cancelling one suggestion must not interrupt R or invalidate another caller's lookup.
        let subscription: vscode.Disposable | undefined;
        try {
            const packages = await Promise.race([
                lookup.packages,
                new Promise<never>((_, reject) => {
                    subscription = token?.onCancellationRequested(() => reject(new vscode.CancellationError()));
                }),
            ]);
            return lookup === this.lookup ? packages.get(name.toLowerCase()) : undefined;
        } finally {
            subscription?.dispose();
        }
    }

    private async readOptions(signal: AbortSignal): Promise<RepositoryOptions> {
        // A busy kernel may defer the probe indefinitely. Never interrupt user work.
        let timer: NodeJS.Timeout | undefined;
        let abort: () => void;
        const timeout = new Promise<never>((_, reject) => {
            abort = () => reject(new vscode.CancellationError());
            signal.addEventListener('abort', abort, { once: true });
            timer = setTimeout(() => reject(new Error('R repository options unavailable')), 5000);
        });
        try {
            const response = await Promise.race([this.session.evaluate(sessionOptions), timeout]);
            return response.result;
        } finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort!);
        }
    }

    private async fetch(allowPak: boolean, signal: AbortSignal): Promise<Map<string, string>> {
        const metadata = this.session.runtimeMetadata.extraRuntimeData as PersistedRMetadataExtra | undefined;
        const executable = metadata?.scriptpath ?? metadata?.retPayload?.scriptPath;
        if (!executable || !path.isAbsolute(executable) || !vscode.workspace.isTrusted) {
            return new Map();
        }

        const options = await this.readOptions(signal);
        if (signal.aborted) {
            return new Map();
        }
        const code = helperCode(options, allowPak);
        const stdout = await new Promise<string>((resolve, reject) => {
            const child = execFile(
                executable,
                ['--vanilla', '-'],
                {
                    signal,
                    env: { ...process.env, ...metadata?.retPayload?.environmentVariables, ...options.network },
                    timeout: 90_000,
                    maxBuffer: 8 * 1024 * 1024,
                    windowsHide: true,
                    encoding: 'utf8',
                },
                (error, output) => error ? reject(error) : resolve(output),
            );
            child.stdin?.on('error', reject);
            child.stdin?.end(code);
        });

        const packages = new Map<string, string>();
        for (const line of stdout.split(/\r?\n/)) {
            const match = /^package=([A-Za-z][A-Za-z0-9.]*)$/.exec(line);
            if (match) {
                packages.set(match[1].toLowerCase(), match[1]);
            }
        }
        return packages;
    }
}
