import * as assert from 'assert';
import * as fs from 'fs';
import * as vscode from 'vscode';
import * as testKit from './kit';
import type { ISupervisorFrameworkApi } from '../types/supervisor-api';

suite('Extension Test Suite', () => {
    test('Extension is present', () => {
        const extension = vscode.extensions.getExtension('mengzhiya.vscode-ark');
        assert.ok(extension, 'Expected extension to be registered');
    });

    test('Local supervisor development dependency is present', () => {
        const extension = vscode.extensions.getExtension('mengzhiya.vscode-supervisor');
        assert.ok(extension, 'Expected local supervisor extension to be registered for tests');
    });

    test('Ark and supervisor activate together', async () => {
        const supervisor = vscode.extensions.getExtension<ISupervisorFrameworkApi>('mengzhiya.vscode-supervisor');
        assert.ok(supervisor, 'Expected local supervisor extension to be registered for tests');
        const api = await supervisor.activate();
        assert.strictEqual(supervisor.isActive, true, 'Expected supervisor extension to be active');

        const ark = vscode.extensions.getExtension('mengzhiya.vscode-ark');
        assert.ok(ark, 'Expected Ark extension to be registered for tests');
        await ark.activate();
        assert.strictEqual(ark.isActive, true, 'Expected Ark extension to be active');
        for (const [extension, id] of [
            ['json', 'r.jsonlite'],
            ['sas7bdat', 'r.haven'],
            ['xpt', 'r.haven'],
        ]) {
            const importers = await api.getDataImporters(extension);
            assert.ok(
                importers.some((importer) => importer.id === id),
                'Missing importer for ' + extension,
            );
        }
    });

    test('Test kit temp dir cleanup', async () => {
        await testKit.withDisposables(async (disposables) => {
            const [dir, disposable] = testKit.makeTempDir('ark-test');
            disposables.push(disposable);
            assert.ok(fs.existsSync(dir), 'Expected temp directory to exist');
        });
    });
});
