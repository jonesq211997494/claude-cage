import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { localRequest } from '../operations.mjs';
import vm from 'node:vm';

// Exercise rejection paths only. Never import the running server, launch a
// browser, query the registry or resolve the host's license directory.
const source = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const license = source('license.mjs');
const server = source('server.mjs');
const html = source('public/index.html');
function section(text, start, end) {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `missing test boundary: ${start}`);
  return text.slice(a, b);
}

function verifier(input) {
  // The embedded public key and crypto.verify are the ones used by Cage.
  const ctx = {
    Buffer, crypto, path: path.posix,
    process: {env: {LOCALAPPDATA: '/synthetic'}},
    os: {hostname: () => 'fixture', arch: () => 'test', cpus: () => []},
    execFileSync: () => 'fixture-machine',
    fs: {
      existsSync: name => name === '/synthetic/ClaudeCage/license.key' && input !== null,
      readFileSync: name => {
        assert.equal(name, '/synthetic/ClaudeCage/license.key');
        return input;
      },
    },
  };
  const code = section(license, 'const PUBLIC_KEY_PEM', 'export function activateLicenseKey');
  return vm.runInNewContext(code.replaceAll('export function ', 'function ') + '\ngetLicenseStatus', ctx);
}

const cases = [
  [null, 'MISSING'],
  ['not-a-license', 'INVALID_FORMAT'],
  ['CAGE-e30.' + Buffer.alloc(64).toString('base64url'), 'BAD_SIGNATURE'],
];

test('offline verifier rejects absent, malformed and unsigned data with the embedded key', () => {
  for (const [input, reason] of cases) {
    const status = verifier(input)();
    assert.equal(status.valid, false);
    assert.equal(status.reason, reason);
  }
});

test('protected HTTP and WebSocket handlers reject an unlicensed client before dispatch', async () => {
  const handlers = section(server, 'function sendJson(res,', 'function readBody(') +
    section(server, 'const server = http.createServer(', '// ---------- Tri WebSocket Router') +
    section(server, 'server.on("upgrade",', 'wssPty.on("connection",');
  for (const [input, reason] of cases) {
    let request, upgrade;
    const ctx = {
      URL, localRequest, HOST: '127.0.0.1', PORT: 1, getLicenseStatus: verifier(input),
      shuttingDown: false, activeHandlers: 0, openResponses: new Set(),
      settingsCurrent: () => true, cancelPendingExitShutdown() {},
      http: { createServer(fn) {
        request = fn;
        return {on(event, cb) { assert.equal(event, 'upgrade'); upgrade = cb; }};
      }},
    };
    vm.runInNewContext(handlers, ctx);
    for (const [url, method] of [['/api/license/status','GET'], ['/api/maintenance/report?live=1','GET'],
      ['/api/live-mount/list','GET'], ['/api/local-exec/config','POST'], ['/api/app-config','POST'], ['/api/operations/devices/pair','POST'], ['/api/operations/history-share/view','POST']]) {
      let status, data, close;
      await request({url, method, headers:{host:'127.0.0.1:1',origin:'http://127.0.0.1:1'}}, {
        setHeader(){},
        once(event, fn) { assert.equal(event, 'close'); close = fn; },
        writeHead(code) { status = code; },
        end(body) { data = JSON.parse(body); close(); },
      });
      if (url === '/api/license/status') {
        assert.equal(status, 200); assert.equal(data.valid, false); assert.equal(data.reason, reason);
      } else {
        assert.equal(status, 403, url); assert.equal(data.error, 'LICENSE_REQUIRED');
        assert.equal(data.license.reason, reason);
      }
      assert.equal(ctx.activeHandlers, 0);
      assert.equal(ctx.openResponses.size, 0);
    }
    for (const url of ['/ws/pty','/ws/desktop','/ws/browser']) {
      const events = [];
      upgrade({url}, {write: msg => events.push(msg), destroy: () => events.push('closed')});
      assert.deepEqual(events, ['HTTP/1.1 403 Forbidden\r\n\r\n','closed']);
    }
  }
});

test('UI initialization keeps the gate open and never boots the app without a license', async () => {
  const gate = section(html, 'let appInitialized = false;', '$("btnCopyMid").onclick') +
    section(html, '(async function init() {', '</script>');
  for (const [input] of cases) {
    const nodes = new Map();
    function $(id) {
      assert.ok(html.includes(`id="${id}"`), id);
      const classes = new Set();
      if (!nodes.has(id)) nodes.set(id, {style:{}, focus() {}, classList:{
        add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c),
      }});
      return nodes.get(id);
    }
    const calls = [];
    await vm.runInNewContext(gate, {
      $, api: async url => { calls.push(url); return verifier(input)(); },
      bootAppAfterLicense: () => assert.fail('unexpected app start'),
    });
    assert.deepEqual(calls, ['/api/license/status']);
    assert.equal($('btnLicGateClose').style.display, 'none');
    $('btnLicGateClose').onclick();
    $('licenseGate').onclick({target:$('licenseGate')});
    assert.ok($('licenseGate').classList.contains('open'));
  }
});
