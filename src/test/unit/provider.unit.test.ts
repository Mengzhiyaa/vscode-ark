import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { RLanguageRuntimeProvider } from '../../rLanguageContribution';
import * as providerRetModule from '../../runtime/provider-ret';
import * as rInstallationModule from '../../runtime/r-installation';
import {
    computeRootSignatureEntries,
    deduplicateRInstallations,
    discoverRInstallations,
    getBestRInstallation,
    getConfiguredInstallation,
    isRRuntimeCacheable,
} from '../../runtime/provider';
import { ReasonDiscovered, RInstallation } from '../../runtime/r-installation';

function makeLogChannel(): vscode.LogOutputChannel {
    return {
        trace() {
            return;
        },
        debug() {
            return;
        },
        info() {
            return;
        },
        warn() {
            return;
        },
        error() {
            return;
        },
        append() {
            return;
        },
        appendLine() {
            return;
        },
        replace() {
            return;
        },
        clear() {
            return;
        },
        show() {
            return;
        },
        hide() {
            return;
        },
        dispose() {
            return;
        },
        name: 'test',
        logLevel: vscode.LogLevel.Info,
        onDidChangeLogLevel: (() => new vscode.Disposable(() => {})) as vscode.Event<vscode.LogLevel>,
    } as unknown as vscode.LogOutputChannel;
}

function stubArkConfiguration(values: Record<string, unknown> = {}): () => void {
    const originalGetConfiguration = vscode.workspace.getConfiguration.bind(vscode.workspace);
    (vscode.workspace as { getConfiguration: typeof vscode.workspace.getConfiguration }).getConfiguration = ((
        section?: string,
    ) => {
        if (section !== 'ark') {
            return originalGetConfiguration(section);
        }

        return {
            get: <T>(key: string, defaultValue?: T) => {
                return (key in values ? values[key] : defaultValue) as T;
            },
        } as vscode.WorkspaceConfiguration;
    }) as typeof vscode.workspace.getConfiguration;

    return () => {
        (vscode.workspace as { getConfiguration: typeof vscode.workspace.getConfiguration }).getConfiguration =
            originalGetConfiguration;
    };
}

suite('[Unit] provider discovery', () => {
    const originalHasNativeRFinder = providerRetModule.hasNativeRFinder;
    const originalGetBestRetInstallation = providerRetModule.getBestRetInstallation;
    const originalDiscoverRetInstallations = providerRetModule.discoverRetInstallations;
    const originalProbeRInstallation = rInstallationModule.probeRInstallation;
    let restoreConfiguration: (() => void) | undefined;

    setup(() => {
        restoreConfiguration = stubArkConfiguration();
    });

    teardown(() => {
        restoreConfiguration?.();
        restoreConfiguration = undefined;
        (providerRetModule as { hasNativeRFinder: typeof providerRetModule.hasNativeRFinder }).hasNativeRFinder =
            originalHasNativeRFinder;
        (
            providerRetModule as { getBestRetInstallation: typeof providerRetModule.getBestRetInstallation }
        ).getBestRetInstallation = originalGetBestRetInstallation;
        (
            providerRetModule as { discoverRetInstallations: typeof providerRetModule.discoverRetInstallations }
        ).discoverRetInstallations = originalDiscoverRetInstallations;
        (
            rInstallationModule as { probeRInstallation: typeof rInstallationModule.probeRInstallation }
        ).probeRInstallation = originalProbeRInstallation;
    });

    test('refreshes the inventory when RET can discover changes outside the system roots', () => {
        const provider = new RLanguageRuntimeProvider({} as vscode.ExtensionContext);
        const ret = providerRetModule as { hasNativeRFinder: typeof providerRetModule.hasNativeRFinder };
        ret.hasNativeRFinder = () => false;
        assert.strictEqual(provider.alwaysRediscover, false);
        ret.hasNativeRFinder = () => true;
        assert.strictEqual(provider.alwaysRediscover, true);
    });

    test('does not fall back to legacy TypeScript discovery when RET is unavailable', async () => {
        (providerRetModule as { hasNativeRFinder: typeof providerRetModule.hasNativeRFinder }).hasNativeRFinder = (() =>
            false) as typeof providerRetModule.hasNativeRFinder;

        const installation = await getBestRInstallation(makeLogChannel());
        const discovered = await discoverRInstallations(makeLogChannel());

        assert.strictEqual(installation, undefined);
        assert.deepStrictEqual(discovered, []);
    });

    test('discards a partial inventory on RET failure', async () => {
        (providerRetModule as { hasNativeRFinder: typeof providerRetModule.hasNativeRFinder }).hasNativeRFinder = () =>
            true;
        (
            providerRetModule as { discoverRetInstallations: typeof providerRetModule.discoverRetInstallations }
        ).discoverRetInstallations = async function* () {
            yield new RInstallation({
                displayName: 'RET R',
                binpath: '/opt/R/4.4.1/bin/R',
                homepath: '/opt/R/4.4.1/lib/R',
                version: '4.4.1',
                source: 'system',
            });
            throw new Error('RET disconnected');
        };
        assert.deepStrictEqual(await discoverRInstallations(makeLogChannel()), []);
    });

    test('uses RET discovery results when available', async () => {
        const retInstallation = new RInstallation({
            displayName: 'RET R',
            binpath: '/opt/R/4.4.1/bin/R',
            homepath: '/opt/R/4.4.1/lib/R',
            version: '4.4.1',
            source: 'system',
        });

        (providerRetModule as { hasNativeRFinder: typeof providerRetModule.hasNativeRFinder }).hasNativeRFinder = (() =>
            true) as typeof providerRetModule.hasNativeRFinder;
        (
            providerRetModule as { getBestRetInstallation: typeof providerRetModule.getBestRetInstallation }
        ).getBestRetInstallation = (async () => retInstallation) as typeof providerRetModule.getBestRetInstallation;
        (
            providerRetModule as { discoverRetInstallations: typeof providerRetModule.discoverRetInstallations }
        ).discoverRetInstallations = async function* () {
            yield retInstallation;
        } as typeof providerRetModule.discoverRetInstallations;

        const installation = await getBestRInstallation(makeLogChannel());
        const discovered = await discoverRInstallations(makeLogChannel());

        assert.strictEqual(installation?.binpath, '/opt/R/4.4.1/bin/R');
        assert.strictEqual(installation?.current, true);
        assert.deepStrictEqual(
            discovered.map((item) => item.binpath),
            ['/opt/R/4.4.1/bin/R'],
        );
    });

    test('ignores configured R paths that are below the minimum supported version', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-provider-unit-'));
        const configuredPath = path.join(tempDir, 'R');
        fs.writeFileSync(configuredPath, '');
        restoreConfiguration?.();
        restoreConfiguration = stubArkConfiguration({ 'r.path': configuredPath });

        const unsupportedInstallation = new RInstallation({
            binpath: configuredPath,
            homepath: path.join(tempDir, 'lib', 'R'),
            version: '4.1.3',
            source: 'configured',
        });

        (providerRetModule as { hasNativeRFinder: typeof providerRetModule.hasNativeRFinder }).hasNativeRFinder = (() =>
            false) as typeof providerRetModule.hasNativeRFinder;
        (
            rInstallationModule as { probeRInstallation: typeof rInstallationModule.probeRInstallation }
        ).probeRInstallation = (async () => unsupportedInstallation) as typeof rInstallationModule.probeRInstallation;

        const installation = await getBestRInstallation(makeLogChannel());
        const discovered = await discoverRInstallations(makeLogChannel());

        assert.strictEqual(installation, undefined);
        assert.deepStrictEqual(discovered, []);

        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('prefers the configured R with its RET environment and startup command', async () => {
        const configured = process.execPath;
        restoreConfiguration?.();
        restoreConfiguration = stubArkConfiguration({ 'r.path': configured });
        const installed = new RInstallation({
            binpath: configured,
            homepath: path.dirname(configured),
            version: '4.4.1',
            current: true,
            startupCommand: 'conda activate r-env',
            environmentVariables: { R_LIBS: '/workspace/library' },
        });
        const pin = await getConfiguredInstallation(makeLogChannel(), [installed]);
        assert.strictEqual(pin?.source, 'configured');
        assert.strictEqual(pin?.startupCommand, installed.startupCommand);
        assert.strictEqual(pin?.environmentVariables?.R_LIBS, '/workspace/library');
    });

    test('pins only the selected Pixi environment when two share an executable', function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-linked-pixi-'));
        try {
            const binary = (name: string) => path.join(root, name, 'bin', 'R');
            restoreConfiguration?.();
            restoreConfiguration = stubArkConfiguration({ 'r.path': binary('selected') });
            const installations = ['other', 'selected'].map((name) => {
                fs.mkdirSync(path.dirname(binary(name)), { recursive: true });
                fs.symlinkSync(process.execPath, binary(name));
                return new RInstallation({
                    version: '4.4.1',
                    binpath: binary(name),
                    homepath: path.join(root, name, 'lib', 'R'),
                    packagerMetadata: { kind: 'pixi', environmentPath: path.join(root, name) },
                });
            });
            const results = deduplicateRInstallations(installations);
            assert.deepStrictEqual(
                results.map((item) => item.default),
                [false, true],
            );
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('normalizes RET wire metadata and lists each Pixi environment once', () => {
        const makePixi = (name: string, suffix: string) => {
            const prefix = '/project/.pixi/envs/' + name;
            return rInstallationModule.convertNativeEnvToRInstallation({
                executable: prefix + suffix,
                home: prefix + '/lib/R',
                version: '4.4.1',
                kind: 'Pixi',
                orthogonal: true,
                locatorMetadata: {
                    type: 'pixi',
                    environment_path: prefix,
                    manifest_path: '/project/pixi.toml',
                    environment_name: name,
                },
            })!;
        };
        const results = deduplicateRInstallations([
            makePixi('default', '/lib/R/bin/R'),
            makePixi('analysis', '/bin/R'),
            makePixi('default', '/bin/R'),
        ]);
        assert.deepStrictEqual(
            results.map((item) => item.binpath),
            ['/project/.pixi/envs/default/bin/R', '/project/.pixi/envs/analysis/bin/R'],
        );
        assert.deepStrictEqual(results[0].packagerMetadata, {
            kind: 'pixi',
            environmentPath: '/project/.pixi/envs/default',
            manifestPath: '/project/pixi.toml',
            environmentName: 'default',
        });
    });

    test('only caches system-scoped R installations', () => {
        const system = new RInstallation({
            binpath: '/opt/R/4.4.1/bin/R',
            homepath: '/opt/R/4.4.1/lib/R',
            version: '4.4.1',
            reasonDiscovered: [ReasonDiscovered.HQ],
        });
        const pixi = new RInstallation({
            binpath: '/tmp/project/.pixi/envs/default/bin/R',
            homepath: '/tmp/project/.pixi/envs/default/lib/R',
            version: '4.4.1',
            reasonDiscovered: [ReasonDiscovered.PIXI],
            packagerMetadata: {
                kind: 'pixi',
                environmentPath: '/tmp/project/.pixi/envs/default',
            },
        });

        assert.strictEqual(isRRuntimeCacheable(system), true);
        assert.strictEqual(isRRuntimeCacheable(pixi), false);
    });

    test('root signature entries retain absent roots and follow symlinks', () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-root-signature-'));
        const target = path.join(tempDir, 'R-4.4');
        const current = path.join(tempDir, 'current');
        const absent = path.join(tempDir, 'future');
        fs.mkdirSync(target);
        fs.symlinkSync(target, current, 'dir');

        const entries = computeRootSignatureEntries([current, target, absent]);

        assert.strictEqual(entries.length, 2);
        assert.strictEqual(entries[0].path, fs.realpathSync(target));
        assert.strictEqual(entries[0].exists, true);
        assert.strictEqual(entries[1].path, absent);
        assert.strictEqual(entries[1].exists, false);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });
});
