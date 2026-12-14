import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { NativeRFinderImpl } from '../../runtime/native-r-finder';

// Replies to refresh only after a second RPC. A client that buffers the first
// installation until the final reply cannot complete the test.
const server = String.raw`#!/usr/bin/env node
const fs = require('fs');
const log = message => fs.appendFileSync(__filename + '.log', message + '\n');
const send = data => {
    const body = JSON.stringify({ jsonrpc:'2.0', ...data });
    process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
};
let pending, buffer = Buffer.alloc(0);
const item = {executable:'/test/R',home:'/test', version:'4.4.1',kind:'Pixi'};
process.stdin.on('end', () => log('EOF'));
process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer,chunk]);
    while (true) {
        const boundary = buffer.indexOf('\r\n\r\n');
        if (boundary < 0) return;
        const size = Number(/Content-Length: (\d+)/i.exec(buffer.toString('utf8',0,boundary))[1]);
        const end = boundary + 4 + size;
        if (buffer.length < end) return;
        const {id,method,params} = JSON.parse(buffer.toString('utf8',boundary+4,end));
        buffer = buffer.subarray(end);
        log(method);
        if (method === 'configure') {
            log(params.cacheDirectory);
            send({id,result:null});
        } else if (method === 'refresh') {
            pending = id;
            send({method:'installation',params:item});
        } else if (params.searchPath === 'crash') {
            process.exit(1);
        } else if (params.searchPath !== 'stall') {
            send({id,result:[item]});
            if (pending !== undefined) {
                send({id:pending,result:{duration:5}});
                pending = undefined;
            }
        }
    }
});
`;

suite('[Unit] Native RET connection', () => {
    let root: string;
    let executable: string;
    let finder: NativeRFinderImpl;
    let log: vscode.LogOutputChannel;

    setup(function () {
        if (process.platform === 'win32' || vscode.workspace.getConfiguration('ark').get<string>('ret.path')) {
            this.skip();
        }
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'ret-client-'));
        executable = path.join(root, 'resources', 'ret', 'ret');
        fs.mkdirSync(path.dirname(executable), { recursive: true });
        fs.writeFileSync(executable, server, { mode: 0o755 });
        log = vscode.window.createOutputChannel('RET fixture', { log: true });
        finder = new NativeRFinderImpl(root, log, path.join(root, 'cache'), 1500);
    });

    teardown(async () => {
        if (finder) {
            await finder.shutdown();
            log.dispose();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('streams, replays and coalesces concurrent refresh results and closes stdin', async () => {
        const first = finder.refresh()[Symbol.asyncIterator]();
        const second = finder.refresh()[Symbol.asyncIterator]();
        assert.strictEqual((await first.next()).value.executable, '/test/R');
        assert.strictEqual((await second.next()).value.executable, '/test/R');
        await finder.find('finish');
        assert.ok((await first.next()).done);
        assert.ok((await second.next()).done);
        await finder.shutdown();
        assert.deepStrictEqual(
            fs
                .readFileSync(executable + '.log', 'utf8')
                .trim()
                .split('\n'),
            ['configure', path.join(root, 'cache'), 'refresh', 'find', 'EOF'],
        );
        assert.strictEqual(finder.available, false);
    });

    test('rejects pending work on exit or deadline and configures a fresh connection', async () => {
        await assert.rejects(finder.find('crash'));
        assert.strictEqual((await finder.find('ok')).length, 1);
        await assert.rejects(finder.find('stall'), /RET find timed out/);
        assert.strictEqual((await finder.find('ok')).length, 1);
        await finder.shutdown();
        const lines = fs
            .readFileSync(executable + '.log', 'utf8')
            .trim()
            .split('\n');
        assert.strictEqual(lines.filter((line) => line === 'configure').length, 3);
        assert.strictEqual(lines.filter((line) => line === 'EOF').length, 2);
    });

    test('shutdown rejects an unfinished refresh and lets the server observe EOF', async () => {
        const iterator = finder.refresh()[Symbol.asyncIterator]();
        assert.strictEqual((await iterator.next()).value.executable, '/test/R');
        const rejected = assert.rejects(iterator.next());
        await finder.shutdown();
        await rejected;
        assert.ok(fs.readFileSync(executable + '.log', 'utf8').endsWith('EOF\n'));
    });
});
