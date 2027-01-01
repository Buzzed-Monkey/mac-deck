import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as data from './claude-data.mjs';
import { createServer, createTerminalInput, usbSerial, linkPhone } from './server.mjs';
import { createVoice } from './voice.mjs';
import { createMac, keyArgs } from './mac.mjs';
import { createSessions } from './sessions.mjs';
import { authorizedKey, writeWifi, wifiOn, wifiDevice } from './wifi.mjs';
import { addToSettings, installSettings, uninstallSettings, plist, buildVoice } from './deck.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deck-test-'));
const line = (o) => JSON.stringify(o);

test('transcript parser skips unknown, meta, command and cut lines', () => {
  const at = '2026-01-01T00:00:00Z';
  const text = [
    line({ type: 'summary', summary: 'x' }),
    'garbage',
    'null',
    line({ type: 'user', timestamp: at, isMeta: true, message: { content: 'meta' } }),
    line({ type: 'user', timestamp: at, message: { content: '<command-name>/x</command-name>' } }),
    line({ type: 'user', timestamp: at, message: { content: '<local-command-stdout>y' } }),
    line({ type: 'user', uuid: 'u1', timestamp: at, message: { content: 'hello' } }),
    line({ type: 'assistant', uuid: 'a1', timestamp: at, message: { stop_reason: 'tool_use', content: [
      { type: 'thinking', thinking: 'hm' },
      { type: 'thinking', thinking: '' },
      { type: 'text', text: 'hi' },
      { type: 'tool_use', name: 'Bash', input: { command: 'ls -l' } },
    ] } }),
    line({ type: 'user', uuid: 'u2', timestamp: at, message: { content: [
      { type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'boom' }] },
      { type: 'tool_result', content: 'fine' },
    ] } }),
    line({ type: 'assistant', uuid: 'a2', timestamp: at, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'all done' }] } }),
    '{"type":"assistant","message":{"content":"cu',
  ].join('\n');
  assert.deepEqual(data.parseTranscript(text).items.map((i) => [i.who, i.text]),
    [['you', '/x'], ['you', 'hello'], ['thinking', 'hm'], ['thinking', 'hi'], ['tool', 'Bash: ls -l'], ['error', 'boom'], ['claude', 'all done']]);
});

test('transcript is followed as it grows, across huge and half-written lines', () => {
  const file = path.join(tmp(), 't.jsonl');
  const row = (text) => `${line({ type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { content: text } })}\n`;
  const seen = () => data.readTranscript(file).items.map((i) => i.text);
  const image = line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(3e6) }] } });
  fs.writeFileSync(file, `${row('one')}${image}\n`);
  assert.deepEqual(seen(), ['one']);
  const next = row('été');
  const bytes = Buffer.from(next);
  const cut = bytes.indexOf(Buffer.from('é')) + 1; // in the middle of a character
  fs.appendFileSync(file, bytes.subarray(0, cut));
  assert.deepEqual(seen(), ['one']);
  fs.appendFileSync(file, bytes.subarray(cut));
  assert.deepEqual(seen(), ['one', 'été']);
  fs.writeFileSync(file, row('new'));
  assert.deepEqual(seen(), ['new']);
  const big = path.join(tmp(), 'big.jsonl');
  fs.writeFileSync(big, row('a'.repeat(500)) + row('b'));
  assert.deepEqual(data.readTranscript(big, 200).items.map((i) => i.text), ['b']);
});

test('session state', () => {
  const s = data.deriveState;
  assert.equal(s({ status: 'busy', pid: 1 }, true), 'needs_you');
  assert.equal(s({ status: 'waiting', pid: 1 }), 'needs_you');
  assert.equal(s({ state: 'blocked' }), 'needs_you');
  assert.equal(s({ status: 'busy', pid: 1, state: 'done' }), 'working');
  assert.equal(s({ status: 'idle', pid: 1, state: 'done' }), 'done');
  assert.equal(s({ status: 'idle', pid: 1 }), 'idle');
  assert.equal(s({ state: 'failed' }), 'failed');
  assert.equal(s({ state: 'stopped' }), 'stopped');
  assert.equal(s({}), 'done');
});

test('limits take the latest window, then the highest use, and drop reset windows', () => {
  const now = 1000000;
  const st = (pct, resets, savedAt, week) => ({ savedAt, rate_limits: {
    five_hour: { used_percentage: pct, resets_at: resets }, seven_day: week } });
  const out = data.selectLimits([
    st(90, 2000, 5), st(10, 3000, 1), st(40, 3000, 2), st(20, 3000, 9),
    st(99, 500, 10, { used_percentage: 5, resets_at: 100 }), {}, null,
  ], now);
  assert.deepEqual(out, { fiveHour: { pct: 40, resetsAt: 3000 }, sevenDay: null, asOf: 2 });
});

test('running subagents need a live parent, no finished flag and a fresh transcript', () => {
  const dir = tmp();
  const subs = path.join(dir, 's1', 'subagents');
  fs.mkdirSync(subs, { recursive: true });
  for (const [id, meta] of [['a', {}], ['b', { finished: true }]]) {
    fs.writeFileSync(path.join(subs, `agent-${id}.meta.json`), line({ agentType: 'x', description: id, ...meta }));
    fs.writeFileSync(path.join(subs, `agent-${id}.jsonl`), '');
  }
  const t = path.join(dir, 's1.jsonl');
  const running = (alive, later) => data.readSubagents(t, alive, Date.now() + later).filter((s) => s.running).map((s) => s.id);
  assert.deepEqual(running(true, 0), ['a']);
  assert.deepEqual(running(false, 0), []);
  assert.deepEqual(running(true, 11 * 60000), []);
});

test('usb device selection ignores network and unauthorized entries', () => {
  const out = 'List of devices attached\n192.0.2.4:5555\tdevice\nadb-X._adb-tls-connect._tcp\tdevice\nAAA\tunauthorized\nBBB\tdevice\n';
  assert.equal(usbSerial(out), 'BBB');
  assert.equal(usbSerial('List of devices attached\n'), null);
});

async function start(agent = {}, voiceFor = () => undefined, sessionsFor = () => undefined, lastInput = async () => 0, macFor = () => undefined, listAgents) {
  const home = tmp();
  const claudeDir = tmp();
  fs.mkdirSync(path.join(claudeDir, 'projects', 'p'), { recursive: true });
  const server = createServer({ home, claudeDir, listAgents: listAgents || (async () => [
    { sessionId: 's1', cwd: '/x/proj', pid: 1, status: 'waiting', kind: 'interactive', ...agent }]), lastInput, sweepMs: 30, voice: voiceFor(home), sessions: sessionsFor(home), mac: macFor(home) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const key = fs.readFileSync(path.join(home, 'key'), 'utf8');
  const origin = `http://localhost:${port}`;

  const call = (method, url, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text && text[0] === '{' ? JSON.parse(text) : text }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const cookie = { cookie: `mac_deck=${key}` };
  const deck = async () => (await call('GET', '/api/deck', { headers: cookie })).body;
  const answer = (body, headers = {}) => call('POST', '/api/answer', {
    headers: { ...cookie, origin, 'content-type': 'application/json', ...headers }, body: line(body) });

  async function until(check) {
    for (let i = 0; i < 100; i += 1) {
      const value = check(await deck());
      if (value) return value;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('timed out');
  }

  // Runs the real hook.mjs against this server.
  function hook(tool, input, extra) {
    let child;
    const out = new Promise((resolve) => {
      child = execFile(process.execPath, [path.join(root, 'hook.mjs')],
        { env: { ...process.env, DECK_HOME: home, DECK_PORT: String(port) } },
        (err, stdout) => resolve(stdout ? JSON.parse(stdout).hookSpecificOutput.decision : ''));
      child.stdin.end(line({ session_id: 's1', cwd: '/x/proj', tool_name: tool, tool_input: input, ...extra }));
    });
    return { child, out, item: () => until((d) => d.pending.find((p) => p.tool === tool)) };
  }

  const stop = () => { server.closeAllConnections(); server.close(); };
  return { home, claudeDir, port, key, origin, call, cookie, deck, answer, until, hook, stop };
}

test('auth: key, cookie, Host, Origin, traversal', async (t) => {
  const s = await start();
  t.after(s.stop);
  assert.equal(fs.statSync(path.join(s.home, 'key')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(s.home).mode & 0o777, 0o700);
  assert.equal((await s.call('GET', '/api/deck')).status, 401);
  assert.equal((await s.call('GET', '/api/deck', { headers: { cookie: 'mac_deck=no' } })).status, 401);
  assert.equal((await s.call('POST', '/hook', { body: '{}' })).status, 401);
  assert.equal((await s.call('GET', '/pair?k=no')).status, 401);
  const paired = await s.call('GET', `/pair?k=${s.key}`);
  assert.equal(paired.status, 302);
  assert.match(paired.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  assert.match((await s.call('GET', '/')).body, /<title>Mac Deck</);
  assert.match((await s.call('GET', '/claude')).body, /<title>Claude sessions</);
  for (const url of ['/', '/claude', '/api/deck']) {
    assert.equal((await s.call('GET', url, { headers: { ...s.cookie, host: `evil.test:${s.port}` } })).status, 403);
  }
  assert.equal((await s.answer({ id: 'x', behavior: 'allow' }, { origin: 'http://evil.test' })).status, 403);
  assert.equal((await s.answer({ id: 'x', behavior: 'allow' }, { 'content-type': 'text/plain' })).status, 415);
  for (const url of ['/api/session/..%2F..%2Fkey', '/api/session/../../key', '/../server.mjs', '/api/session/s1?agent=../../key']) {
    const res = await s.call('GET', url, { headers: s.cookie });
    assert.ok([400, 404].includes(res.status), `${url} gave ${res.status}`);
  }
  assert.equal((await s.call('GET', '/api/session/s1', { headers: s.cookie })).status, 200);
});

test('permission: first answer wins, updatedInput is never taken from the phone', async (t) => {
  const s = await start();
  t.after(s.stop);
  const h = s.hook('Bash', { command: 'echo hi' });
  const item = await h.item();
  assert.equal(item.kind, 'permission');
  assert.equal((await s.deck()).sessions[0].state, 'needs_you');
  assert.equal((await s.answer({ id: item.id, behavior: 'allow', answers: { a: 'b' } })).status, 400);
  assert.equal((await s.answer({ id: item.id, behavior: 'allow', updatedInput: { command: 'rm -rf /' } })).status, 200);
  assert.equal((await s.answer({ id: item.id, behavior: 'deny' })).status, 409);
  assert.deepEqual(await h.out, { behavior: 'allow' });
});

test('question: forged texts rejected, real answers merged into the stored input', async (t) => {
  const s = await start();
  t.after(s.stop);
  const input = { questions: [{ question: 'Colour?', options: [] }, { question: 'Size?', options: [] }] };
  const h = s.hook('AskUserQuestion', input);
  const { id } = await h.item();
  for (const answers of [{ 'Colour?': 'red' }, { 'Colour?': 'red', 'Forged?': 'x' },
    { 'Colour?': 'red', 'Size?': '' }, { 'Colour?': 'red', 'Size?': 'L', 'More?': 'x' }, undefined]) {
    assert.equal((await s.answer({ id, behavior: 'allow', answers })).status, 400);
  }
  const answers = { 'Colour?': 'red, blue', 'Size?': 'L' };
  assert.equal((await s.answer({ id, behavior: 'allow', answers })).status, 200);
  assert.deepEqual(await h.out, { behavior: 'allow', updatedInput: { ...input, answers } });
});

test('plan: approve returns the stored plan, keep planning denies', async (t) => {
  const s = await start();
  t.after(s.stop);
  const a = s.hook('ExitPlanMode', { plan: '# do it' });
  await s.answer({ id: (await a.item()).id, behavior: 'allow' });
  assert.deepEqual(await a.out, { behavior: 'allow', updatedInput: { plan: '# do it' } });
  const b = s.hook('ExitPlanMode', { plan: '# do it' });
  await s.answer({ id: (await b.item()).id, behavior: 'deny', message: 'Keep planning.' });
  assert.deepEqual(await b.out, { behavior: 'deny', message: 'Keep planning.' });
});

test('killing the hook drops the pending item', async (t) => {
  const s = await start();
  t.after(s.stop);
  const h = s.hook('Bash', { command: 'x' });
  const { id } = await h.item();
  h.child.kill();
  await s.until((d) => d.pending.length === 0);
  assert.equal((await s.answer({ id, behavior: 'allow' })).status, 409);
});

test('accepting on the Mac drops the pending item once its call has a result', async (t) => {
  const s = await start();
  t.after(s.stop);
  const h = s.hook('Bash', { command: 'x' });
  await h.item();
  const file = path.join(s.claudeDir, 'projects', 'p', 's1.jsonl');
  const row = (content) => `${line({ type: 'user', timestamp: new Date().toISOString(), message: { content } })}\n`;
  const use = (id, command) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
  const result = (id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' });
  fs.writeFileSync(file, row([use('t0', 'other'), use('t1', 'x')]) + row([result('t0')]));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await s.deck()).pending.length, 1, 'another call finishing must not drop it');
  fs.appendFileSync(file, row([result('t1')]));
  await s.until((d) => d.pending.length === 0);
  assert.equal(await h.out, '');
});

test('a session that is no longer waiting drops its pending item after the grace period', async (t) => {
  const s = await start({ status: 'busy' });
  t.after(s.stop);
  const h = s.hook('Bash', { command: 'x' });
  await h.item();
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal((await s.deck()).pending.length, 1);
  assert.equal(await h.out, '');
});

test('a failed session listing is flagged and logged once, and approvals stay answerable', async (t) => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const log = t.mock.method(console, 'error', () => {});
  const logged = () => log.mock.calls.map((c) => c.arguments).filter(([first]) => first === 'claude agents failed:').map(([, why]) => why);
  let result = new Error('no claude');
  const s = await start({}, undefined, undefined, undefined, undefined, async () => {
    if (result instanceof Error) throw result;
    return result;
  });
  t.after(s.stop);
  const next = async () => {
    clock += 2000; // past the cache
    const d = await s.deck();
    return [d.listFailed, d.sessions.map((x) => x.id)];
  };

  assert.deepEqual(await next(), [true, []]);
  assert.deepEqual(await next(), [true, []]);
  assert.deepEqual(logged(), ['no claude']);
  result = {};
  assert.deepEqual(await next(), [true, []]);
  result = [{ sessionId: 's1', pid: 1, status: 'busy' }];
  assert.deepEqual(await next(), [undefined, ['s1']]);
  result = new Error('no claude');
  assert.deepEqual(await next(), [true, ['s1']]);
  assert.deepEqual(logged(), ['no claude', 'not a list', 'no claude']);

  const h = s.hook('Bash', { command: 'x' });
  const { id } = await h.item();
  clock += 5000; // past the grace period, with the old list still saying busy
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await s.deck()).pending.length, 1);
  assert.equal((await s.answer({ id, behavior: 'allow' })).status, 200);
  assert.deepEqual(await h.out, { behavior: 'allow' });
});

test('dictation: a recording becomes text and leaves no file behind', async (t) => {
  let home;
  const s = await start({ status: 'idle' }, (h) => { home = h; return createVoice({ home, recognise: async (locale, file) => `${locale} ${fs.readFileSync(file).length}\n` }); });
  t.after(s.stop);
  const post = (lang, body, headers = {}) => s.call('POST', `/api/voice?lang=${lang}`, {
    headers: { ...s.cookie, origin: s.origin, 'content-type': 'audio/wav', ...headers }, body });
  assert.deepEqual((await post('fr', 'RIFFxxxx')).body, { text: 'fr-FR 8' });
  assert.deepEqual(fs.readdirSync(path.join(home, 'voice')), []);
  assert.equal((await post('constructor', 'RIFFxxxx')).status, 400);
  assert.equal((await post('en', 'not audio')).status, 400);
  assert.equal((await post('en', 'RIFFxxxx', { origin: 'http://evil' })).status, 403);
  assert.equal((await post('en', 'RIFFxxxx', { cookie: '' })).status, 401);
});

test('dictation: without its transcriber, the send helper is still built and the phone is told why', async (t) => {
  const built = [];
  const log = t.mock.method(console, 'log', () => {});
  buildVoice(tmp(), (cmd) => {
    built.push(cmd);
    if (cmd === 'swiftc') throw Object.assign(new Error('Command failed'), { stderr: "x.swift:1:1: error: no SpeechAnalyzer\nx.swift:2:1: error: second\n" });
  });
  assert.deepEqual(built, ['swiftc', 'osacompile', 'plutil', 'plutil', 'codesign']);
  assert.equal(log.mock.calls[0].arguments[0], 'Dictation not available: needs macOS 26 or later (x.swift:1:1: error: no SpeechAnalyzer)');

  const s = await start({ status: 'idle' }, (home) => createVoice({ home }));
  t.after(s.stop);
  const res = await s.call('POST', '/api/voice?lang=en', {
    headers: { ...s.cookie, origin: s.origin, 'content-type': 'audio/wav' }, body: 'RIFFxxxx' });
  assert.equal(res.status, 200);
  assert.match(res.body.error, /macOS 26/);
});

test('dictation: text goes to the tab only when Claude is there and not asking', async (t) => {
  const sent = [];
  let ps = 'ttys001 S+\n';
  let onLaunch = () => {};
  const s = await start({ status: 'idle' }, (home) => createVoice({ home, ps: async () => ps, launch: async ([tty, file]) => {
    await onLaunch();
    if (fs.existsSync(file)) sent.push([tty, fs.readFileSync(file, 'utf8')]);
    fs.writeFileSync(`${file}.status`, fs.existsSync(file) ? 'done' : 'cancelled');
  } }));
  t.after(s.stop);
  const post = async (text, sessionId = 's1') => s.call('POST', '/api/send', {
    headers: { ...s.cookie, origin: s.origin, 'content-type': 'application/json' }, body: line({ sessionId, text }) });

  assert.deepEqual((await post(' fix\u001b[201~\rrm é\t')).body, { ok: true });
  assert.deepEqual(sent, [['/dev/ttys001', 'fix [201~\nrm é']]);
  assert.equal((await post(' \u001b ')).status, 400);
  assert.equal((await post('x', 'nope')).status, 404);
  ps = 'ttys001 T\n';
  assert.match((await post('x')).body.error, /suspended/);
  ps = '?? S\n';
  assert.match((await post('x')).body.error, /Terminal/);

  ps = 'ttys001 S+\n';
  onLaunch = async () => { s.hook('Bash', { command: 'x' }); await s.until((d) => d.pending.length === 1); };
  assert.match((await post('x')).body.error, /asked/, 'a prompt opening meanwhile cancels the message');
  assert.match((await post('x')).body.error, /Answer/);
  assert.equal(sent.length, 1);
});

test('dictation: a session is taken from the start of a send, while ps still runs', async () => {
  const asked = [];
  const launched = [];
  const voice = createVoice({ home: tmp(), ps: () => new Promise((resolve, reject) => asked.push({ resolve, reject })), launch: async ([, file, action]) => {
    launched.push(action);
    fs.writeFileSync(`${file}.status`, 'done');
  } });
  const send = (action) => voice.send('s1', 1, 'x', action);
  const answer = (out) => asked.at(-1).resolve(out);

  for (const action of ['send', 'model', 'mode']) {
    const cancelled = send(action);
    voice.cancel('s1');
    answer('ttys001 S+\n');
    assert.match((await cancelled).error, /asked/);
  }
  assert.deepEqual(launched, []);

  const first = send('send');
  assert.match((await send('mode')).error, /Still sending/);
  answer('ttys001 S+\n');
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(launched, ['send']);

  const failed = send('send');
  asked.at(-1).reject(new Error('ps failed'));
  await assert.rejects(failed, /ps failed/);
  for (const out of ['?? S\n', 'ttys001 T\n']) {
    const refused = send('send');
    answer(out);
    assert.match((await refused).error, /Terminal|suspended/);
  }
  const later = send('send');
  answer('ttys001 S+\n');
  assert.deepEqual(await later, { ok: true });
});

test('sessions start only in trusted folders, and a folder name cannot run a command', async (t) => {
  const root = tmp();
  const odd = path.join(root, "it's $(touch pwned)");
  const untrusted = path.join(tmp(), 'no');
  for (const dir of [odd, untrusted]) fs.mkdirSync(dir);
  const claudeJson = path.join(root, 'claude.json');
  fs.writeFileSync(claudeJson, line({ projects: { [root]: { hasTrustDialogAccepted: true }, [odd]: {}, [untrusted]: {}, [`${root}/gone`]: {} } }));
  const opened = [];
  const s = await start({}, undefined, (home) => createSessions({ home, claudeJson, open: async (file) => {
    // Run the real script with a stand-in for claude.
    const bin = path.join(root, 'claude');
    fs.writeFileSync(bin, '#!/bin/sh\npwd; echo "$@"\n', { mode: 0o755 });
    opened.push(execFileSync(file, { env: { PATH: `${root}:/usr/bin:/bin` }, encoding: 'utf8' }).trim().split('\n'), fs.existsSync(file));
  } }));
  t.after(s.stop);
  const post = (body, headers = {}) => s.call('POST', '/api/new', {
    headers: { ...s.cookie, origin: s.origin, 'content-type': 'application/json', ...headers }, body: line(body) });
  assert.deepEqual((await s.call('GET', '/api/folders', { headers: s.cookie })).body.folders, [root, odd]);
  for (const cwd of [untrusted, `${root}/gone`, '/', '../x', undefined]) assert.equal((await post({ cwd })).status, 400);
  assert.equal((await post({ cwd: odd }, { origin: 'http://evil' })).status, 403);
  assert.equal((await post({ cwd: odd }, { cookie: '' })).status, 401);
  assert.deepEqual(opened, []);
  const { id } = (await post({ cwd: odd })).body;
  assert.deepEqual(opened, [[odd, `--session-id ${id}`], false]);
  assert.deepEqual(fs.readdirSync(odd), []);
});

test('close ends the session it names and nothing else', async (t) => {
  const child = execFile('sleep', ['60']);
  const gone = new Promise((r) => child.on('exit', (code, signal) => r(signal)));
  const stopped = [];
  const agent = { pid: child.pid };
  const s = await start(agent, undefined, (home) => createSessions({ home, stop: async (id) => stopped.push(id) }));
  t.after(s.stop);
  const post = (sessionId, headers = {}) => s.call('POST', '/api/close', {
    headers: { ...s.cookie, origin: s.origin, 'content-type': 'application/json', ...headers }, body: line({ sessionId }) });
  assert.equal((await post('nope')).status, 404);
  assert.equal((await post('s1', { origin: 'http://evil' })).status, 403);
  assert.equal(child.exitCode, null);
  assert.deepEqual((await post('s1')).body, { ok: true });
  assert.equal(await gone, 'SIGTERM');
  const b = await start({ kind: 'background', id: 'ab12' }, undefined, (home) => createSessions({ home, stop: async (id) => stopped.push(id) }));
  t.after(b.stop);
  await b.call('POST', '/api/close', { headers: { ...b.cookie, origin: b.origin, 'content-type': 'application/json' }, body: line({ sessionId: 's1' }) });
  assert.deepEqual(stopped, ['ab12']);
});

test('skills follow the transcript: a full list replaces, a later one adds', () => {
  const list = (names, isInitial) => line({ type: 'attachment', attachment: { type: 'skill_listing', isInitial, names, content: names.map((n) => `- ${n}: about ${n}`).join('\n') } });
  const names = (text, known) => [...data.parseTranscript(text, known).skills];
  const first = data.parseTranscript([list(['old'], true), list(['a:b'], true), list(['c'], false)].join('\n')).skills;
  assert.deepEqual([...first], [['a:b', 'about a:b'], ['c', 'about c']]);
  assert.deepEqual(names('', first), [...first]);
  assert.deepEqual(names(list(['z'], true), first), [['z', 'about z']]);
  const typed = '<command-message>a:b</command-message>\n<command-name>/a:b</command-name>\n<command-args>do it</command-args>';
  assert.equal(data.parseTranscript(line({ type: 'user', message: { content: typed } })).items[0].text, '/a:b do it');
});

test('hook stays silent when the server is down or drops it', async (t) => {
  const s = await start();
  const h = s.hook('Bash', { command: 'x' });
  await h.item();
  s.stop();
  assert.equal(await h.out, '');
  assert.equal(await s.hook('Bash', { command: 'y' }).out, '');
});

test('status line saves limits for a valid id only and always prints', () => {
  const home = tmp();
  const run = (input) => execFileSync(process.execPath, [path.join(root, 'statusline.mjs')],
    { input, env: { ...process.env, DECK_HOME: home } }).toString().trim();
  const rate_limits = { five_hour: { used_percentage: 12.4, resets_at: 2e9 }, seven_day: null };
  assert.equal(run(line({ session_id: 's1', rate_limits })), '5h 12% | 7d --');
  assert.deepEqual(data.readStatuses(home).get('s1').rate_limits, rate_limits);
  assert.equal(run(line({ session_id: '../evil' })), '5h -- | 7d --');
  assert.equal(run('nonsense'), '5h -- | 7d --');
  assert.deepEqual(fs.readdirSync(home), ['status']);
  assert.deepEqual(fs.readdirSync(path.join(home, 'status')), ['s1.json']);
});

function statusFiles(names, days) {
  const home = tmp();
  const dir = path.join(home, 'status');
  fs.mkdirSync(dir);
  const then = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const add = (name, at = then) => {
    fs.writeFileSync(path.join(dir, name), '{}');
    fs.utimesSync(path.join(dir, name), at, at);
  };
  for (const name of names) add(name);
  return { home, add, left: () => fs.readdirSync(dir).sort() };
}

test('old status files are removed, except those of listed sessions and anything outside status/', () => {
  const s = statusFiles(['old.json', 'old.json.12.tmp', 'live.json', 'live.json.12.tmp', 'old.txt'], 31);
  s.add('week.json', new Date(Date.now() - 8 * 24 * 60 * 60 * 1000));
  const outside = path.join(s.home, 'outside.json');
  fs.writeFileSync(outside, '{}');
  fs.utimesSync(outside, new Date(0), new Date(0));
  data.pruneStatuses(s.home, ['live']);
  assert.deepEqual(s.left(), ['live.json', 'live.json.12.tmp', 'old.txt', 'week.json']);
  assert.equal(fs.existsSync(outside), true);
  data.pruneStatuses(tmp(), []); // no status/ yet
});

test('the server prunes status files at startup and daily, but not without the agents list', async (t) => {
  const daily = [];
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    if (ms === 24 * 60 * 60 * 1000) daily.push(fn);
    return { unref() {} };
  });
  const log = t.mock.method(console, 'error', () => {});
  const settle = () => new Promise((r) => setImmediate(r));
  const s = statusFiles(['old.json', 'live.json'], 31);
  let broken = true;
  const server = createServer({ home: s.home, claudeDir: tmp(), listAgents: async () => {
    if (broken) throw new Error('no claude');
    return [{ sessionId: 'live' }];
  } });
  t.after(() => server.close());
  await settle();
  assert.deepEqual(s.left(), ['live.json', 'old.json']);
  assert.equal(log.mock.callCount(), 1);
  broken = false;
  daily[0]();
  await settle();
  assert.deepEqual(s.left(), ['live.json']);
  const again = createServer({ home: s.home, claudeDir: tmp(), listAgents: async () => [] });
  t.after(() => again.close());
  await settle();
  assert.deepEqual(s.left(), []);
});

test('install then uninstall restores settings.json byte for byte', () => {
  const dir = tmp();
  const file = path.join(dir, 'settings.json');
  const home = path.join(dir, 'home');
  // Odd formatting on purpose: a re-serialised file would differ.
  const original = '{"model":"x",\n    "hooks": {"Stop":[{"hooks":[{"type":"command","command":"say done"}]}],"PermissionRequest":[{"matcher":"Bash","hooks":[{"type":"command","command":"mine"}]}]}}\n';
  fs.writeFileSync(file, original, { mode: 0o640 });
  installSettings(file, home);
  installSettings(file, home);
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(s.model, 'x');
  assert.equal(s.hooks.PermissionRequest.length, 2);
  assert.equal(s.hooks.PermissionRequest[1].hooks[0].timeout, 43200);
  assert.match(s.statusLine.command, /statusline\.mjs/);
  uninstallSettings(file, home);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
});

test('install updates an out-of-date permission hook and leaves other hooks alone', () => {
  const script = path.join(root, 'hook.mjs');
  const stale = { type: 'command', command: `"/old/node" "${script}"`, timeout: 60 };
  const foreign = { type: 'command', command: 'mine' };
  const current = { type: 'command', command: `"${process.execPath}" "${script}"`, timeout: 43200 };
  const settings = { hooks: { PermissionRequest: [
    { matcher: 'Bash', hooks: [foreign, stale] },
    { hooks: [stale] },
    { matcher: 'Edit', hooks: [stale, foreign] },
  ] } };
  const next = addToSettings(settings);
  assert.deepEqual(next.hooks.PermissionRequest, [
    { matcher: 'Bash', hooks: [foreign, current] },
    { matcher: 'Edit', hooks: [foreign] },
  ]);
  assert.deepEqual(addToSettings(next), next);
});

test('uninstall keeps later edits; a foreign status line stops install; no file stays no file', () => {
  const dir = tmp();
  const file = path.join(dir, 'settings.json');
  const home = path.join(dir, 'home');
  installSettings(file, home);
  uninstallSettings(file, home);
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, '{}');
  installSettings(file, home);
  fs.writeFileSync(file, line({ ...JSON.parse(fs.readFileSync(file, 'utf8')), theme: 'dark' }));
  uninstallSettings(file, home);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { theme: 'dark' });
  const foreign = '{"statusLine":{"type":"command","command":"other"}}';
  fs.writeFileSync(file, foreign);
  assert.throws(() => installSettings(file, home), /different statusLine/);
  assert.equal(fs.readFileSync(file, 'utf8'), foreign);
});

test('the login server keeps the settings set at install, and sshd gets none', (t) => {
  const names = ['DECK_PORT', 'DECK_HOME', 'CLAUDE_CONFIG_DIR', 'DECK_NO_ADB'];
  const before = names.map((k) => [k, process.env[k]]);
  t.after(() => {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const env = (label) => plist(label, ['x'], 'x.log').match(/<key>EnvironmentVariables<\/key>\s*<dict>(.*)<\/dict>/)[1];
  for (const k of names) delete process.env[k];
  const bare = env('com.mac-deck');
  assert.match(bare, /^<key>PATH<\/key><string>[^<]+<\/string>$/);
  Object.assign(process.env, { DECK_PORT: '5000', DECK_HOME: '/x/a&b', CLAUDE_CONFIG_DIR: '/x/<c>', DECK_NO_ADB: '1' });
  assert.equal(env('com.mac-deck'), `${bare}<key>DECK_PORT</key><string>5000</string><key>DECK_HOME</key><string>/x/a&amp;b</string>`
    + '<key>CLAUDE_CONFIG_DIR</key><string>/x/&lt;c&gt;</string><key>DECK_NO_ADB</key><string>1</string>');
  assert.match(env('com.mac-deck.ssh'), /^<key>PATH<\/key><string>[^<]+<\/string>$/);
});

test('the login server finds claude and adb where the installing shell does, and sshd does not need them', (t) => {
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; });
  const dirs = [tmp(), path.join(tmp(), 'a&b')];
  fs.mkdirSync(dirs[1]);
  fs.writeFileSync(path.join(dirs[0], 'claude'), '', { mode: 0o755 });
  fs.writeFileSync(path.join(dirs[1], 'adb'), '', { mode: 0o755 });
  const paths = (label) => plist(label, ['x'], 'x.log').match(/<key>PATH<\/key><string>([^<]*)<\/string>/)[1].split(':');
  process.env.PATH = '';
  const bare = paths('com.mac-deck');
  const defaults = paths('com.mac-deck.ssh');
  const node = path.dirname(process.execPath);
  assert.deepEqual(bare, [...new Set([node, ...defaults])]);
  process.env.PATH = [dirs[0], dirs[1], dirs[0]].join(':');
  assert.deepEqual(paths('com.mac-deck'), [dirs[0], dirs[1].replace('&', '&amp;'), ...bare]);
  assert.deepEqual(paths('com.mac-deck.ssh'), defaults);
});

// The phone runs Chrome 56, and a modern test browser would not notice these.
test('page files avoid what Chrome 56 lacks', () => {
  const read = (f) => fs.readFileSync(path.join(root, 'public', f), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
  const js = read('app.js');
  for (const code of [js, read('mac/app.js')]) assert.doesNotMatch(code, /\?\.|\?\?|\.\.\.[\w[{]|catch *\{|padStart|replaceChildren|fromEntries|\.flat\(|AbortController|^(import|export) |\.finally\(|innerHTML|,\s*\)/m);
  assert.match(js, /credentials: 'same-origin'/); // Chrome 56 fetch sends no cookie by default
  for (const css of [read('style.css'), read('mac/style.css').replace(/\.grid/g, '')]) assert.doesNotMatch(css, /grid|[^a-z-]gap:|\binset *:|[( :](min|max|clamp)\(|aspect-ratio|focus-visible/);
});

// Runs public/app.js with just enough of a page around it for the deck screen and the mic bar.
function claudePage(fetch, extra) {
  const element = () => {
    const node = {
      childNodes: [],
      attributes: {},
      value: '',
      addEventListener(type, fn) { node['on' + type] = fn; },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      get firstChild() { return node.childNodes[0] || null; },
      appendChild(child) { node.childNodes.push(child); child.parentNode = node; },
      insertBefore(child, before) { node.childNodes.splice(before ? node.childNodes.indexOf(before) : node.childNodes.length, 0, child); child.parentNode = node; },
      removeChild(child) { node.childNodes.splice(node.childNodes.indexOf(child), 1); child.parentNode = null; },
      setAttribute(name, value) { node.attributes[name] = value; },
    };
    return node;
  };
  const ids = {};
  const byId = (id) => ids[id] || (ids[id] = element());
  const timers = [];
  const context = vm.createContext({
    fetch,
    document: { getElementById: byId, createElement: element, createTextNode: element, body: element(), addEventListener() {} },
    window: { addEventListener() {} },
    location: { hash: '' },
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    clearTimeout() {},
    setInterval() {},
    ...extra,
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8'), context);
  return { context, timers, byId };
}

test('Claude page: slow actions get longer than the 8 s of everything else', () => {
  const page = claudePage(() => new Promise(() => {}));
  const wait = (url) => {
    page.context.api(url);
    return page.timers[page.timers.length - 1].ms;
  };
  assert.deepEqual(['/api/voice?lang=fr', '/api/send', '/api/control', '/api/deck', '/api/answer'].map(wait),
    [100000, 30000, 30000, 8000, 8000]);
});

test('Claude page: a screen reader hears each new prompt once', async () => {
  const session = { id: 's1', cwd: '/x/proj', name: 'n', state: 'needs_you', model: 'Opus', contextPct: null, subagents: [], activity: [3] };
  const item = (id, kind) => ({ id, kind, sessionId: 's1', tool: 'Bash', createdAt: 1, input: {} });
  const deck = { now: Date.now(), tz: 0, limits: { fiveHour: { pct: 40, resetsAt: Date.now() / 1000 + 7230 } }, sessions: [session], pending: [item('a', 'question')] };
  const page = claudePage(async () => ({ ok: true, status: 200, json: async () => deck }));
  await new Promise((r) => setImmediate(r)); // the poll made on load
  const say = page.byId('say');
  assert.equal(say.textContent, 'Claude is asking, in proj');
  say.textContent = '';
  await page.context.poll();
  assert.equal(say.textContent, '');
  deck.pending.push(item('b', 'permission'));
  await page.context.poll();
  assert.equal(say.textContent, 'Allow Bash?, in proj');

  const [five, week, , scope] = page.byId('view').firstChild.firstChild.childNodes;
  assert.match(five.attributes['aria-label'], /^5-hour limit, 40%, resets in 2h 00m$/);
  assert.equal(week.attributes['aria-label'], 'weekly limit, no data');
  assert.equal(scope.firstChild.attributes['aria-label'], 'activity, peak 3/min');
});

test('Claude page: says when the sessions cannot be listed, and keeps the older rows', async () => {
  const deck = { now: Date.now(), tz: 0, limits: {}, sessions: [], pending: [], listFailed: true };
  const page = claudePage(async () => ({ ok: true, status: 200, json: async () => deck }));
  await new Promise((r) => setImmediate(r)); // the poll made on load
  const list = page.byId('view').firstChild.childNodes[1];
  const shown = () => list.childNodes.map((n) => n.href || n.textContent);
  const failed = 'Cannot list Claude sessions on the Mac. See ~/.mac-deck/server.log.';
  assert.deepEqual(shown(), [failed]);

  deck.sessions = [{ id: 's1', cwd: '/x/proj', name: 'n', state: 'idle', model: '', contextPct: null, subagents: [], activity: [] }];
  await page.context.poll();
  assert.deepEqual(shown(), [`${failed} This list may be out of date.`, '#/s/s1']);

  delete deck.listFailed;
  await page.context.poll();
  assert.deepEqual(shown(), ['#/s/s1']);

  deck.sessions = [];
  await page.context.poll();
  assert.match(shown().join(), /^No Claude sessions/);
});

test('Claude page: the model button is named after the model', () => {
  const page = claudePage(() => new Promise(() => {}), { localStorage: {} });
  const bar = page.context.micBar('s1');
  const button = bar.node.firstChild.childNodes[1];
  bar.model('Opus 5');
  assert.deepEqual([button.textContent, button.attributes['aria-label']], ['Opus', 'Opus: model, mode and clear']);
  bar.model('');
  assert.deepEqual([button.textContent, button.attributes['aria-label']], ['Mode', 'Model, mode and clear']);
});

test('Claude page: dictated and typed text survive leaving a session mid-way', async () => {
  const answer = {};
  const audioNode = () => ({ connect() {} });
  const page = claudePage((url) => new Promise((resolve) => {
    answer[url.split('?')[0]] = (body) => resolve({ json: async () => body });
  }), {
    localStorage: {},
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
    AudioContext: class {
      createScriptProcessor() { return audioNode(); }
      createMediaStreamSource() { return audioNode(); }
      resume() {}
      close() {}
    },
  });
  const visit = () => {
    const [write, , talk, send] = page.context.micBar('s1').node.childNodes;
    return { text: write.childNodes[0], talk, send };
  };
  const settle = () => new Promise((r) => setImmediate(r));

  const first = visit();
  first.talk.ontouchstart({ preventDefault() {} });
  await settle();
  const written = first.talk.ontouchend();
  page.timers.find((t) => t.ms === 300).fn();
  await settle();
  const second = visit();
  assert.deepEqual([second.talk.textContent, second.talk.disabled], ['Writing...', true]);
  answer['/api/voice']({ text: 'hello' });
  await written;
  assert.deepEqual([second.text.value, second.talk.textContent, second.send.disabled], ['hello', 'Hold to talk', false]);

  const sent = second.send.onclick();
  const third = visit();
  assert.deepEqual([third.text.value, third.send.disabled], ['hello', true]);
  third.text.value = 'hello and more';
  third.text.oninput();
  answer['/api/send']({ ok: true });
  await sent;
  assert.deepEqual([third.text.value, third.send.disabled], ['and more', false]);
});

test('Claude page: a recording above 16 kHz is resampled, so 2 minutes fit the server limit', () => {
  const { context } = claudePage(() => new Promise(() => {}));
  const read = (chunks, rate) => {
    const wav = new DataView(context.wavFile(chunks, rate));
    const samples = [];
    for (let at = 44; at < wav.byteLength; at += 2) samples.push(wav.getInt16(at, true));
    return { size: wav.byteLength, rate: wav.getUint32(24, true), byteRate: wav.getUint32(28, true), data: wav.getUint32(40, true), samples };
  };
  for (const rate of [48000, 44100]) {
    const all = new Float32Array(rate * 120).fill(0.5);
    const chunks = [];
    for (let at = 0; at < all.length; at += 4096) chunks.push(all.subarray(at, at + 4096));
    const wav = read(chunks, rate);
    assert.deepEqual([wav.rate, wav.byteRate, wav.data, wav.size], [16000, 32000, 3840000, 3840044]);
    assert.ok(wav.size < 5 * 1024 * 1024);
    assert.ok(wav.samples.every((v) => v === 16383));
  }
  // Windows of 2 and 3 samples, one of them across two chunks.
  const ramp = Float32Array.from({ length: 12 }, (_, i) => i / 100);
  assert.deepEqual(read([ramp.subarray(0, 4), ramp.subarray(4)], 44100).samples, [163, 983, 1966, 2949]);
  for (const rate of [16000, 8000]) {
    const wav = read([new Float32Array([0.5, -2]), new Float32Array([1])], rate);
    assert.deepEqual([wav.rate, wav.data, wav.samples], [rate, 6, [16383, -32767, 32767]]);
  }
});

test('Claude page: a refusal carries the typed reason, and approving never does', async () => {
  const sent = [];
  const page = claudePage(async (url, options) => {
    if (url !== '/api/answer') return new Promise(() => {});
    sent.push(JSON.parse(options.body));
    return { ok: true, status: 200 };
  });
  const show = (item) => {
    vm.runInContext(`deck = ${line({ limits: {}, pending: [item], sessions: [] })}`, page.context);
    const pin = page.context.document.createElement();
    page.context.drawPin(pin, { id: 's1', cwd: '/x/proj' });
    const [, body, foot] = pin.firstChild.childNodes;
    return { body, buttons: foot.childNodes[1].childNodes };
  };
  const input = {
    permission: { command: 'ls' },
    plan: { plan: '# do it' },
    question: { questions: [{ question: 'Colour?', options: [] }] },
  };
  const skipped = 'The user chose not to answer on the phone.';
  const cases = [
    ['permission', 'Deny', '', { behavior: 'deny' }],
    ['permission', 'Deny', ' use rg ', { behavior: 'deny', message: 'use rg' }],
    ['permission', 'Allow once', 'use rg', { behavior: 'allow' }],
    ['plan', 'Keep planning', ' ', { behavior: 'deny', message: 'Keep planning.' }],
    ['plan', 'Keep planning', 'add tests', { behavior: 'deny', message: 'add tests' }],
    ['plan', 'Approve plan', 'add tests', { behavior: 'allow' }],
    ['question', 'Don\u2019t answer', '', { behavior: 'deny', message: skipped }],
    ['question', 'Don\u2019t answer', 'red', { behavior: 'deny', message: skipped }],
    ['question', 'Send answer', 'red', { behavior: 'allow', answers: { 'Colour?': 'red' } }],
  ];
  for (const [i, [kind, label, typed, expected]] of cases.entries()) {
    const item = { id: `p${i}`, sessionId: 's1', kind, tool: 'Bash', input: input[kind] };
    const textarea = ({ body }) => body.childNodes[body.childNodes.length - 1].childNodes.at(-1);
    const field = textarea(show(item));
    field.value = typed;
    if (field.oninput) field.oninput();
    const card = show(item); // a later visit
    assert.equal(textarea(card).value, typed);
    const button = card.buttons.find((b) => b.textContent === label);
    await button.onclick();
    assert.equal(sent.length, i, `${label} ignores a tap just after the card appears`);
    vm.runInContext('cards', page.context).get(item.id).born = 0;
    await button.onclick();
    assert.deepEqual(sent[i], { id: item.id, ...expected });
  }
});

test('Claude page: a card names the folder of the call and the agent asking', async (t) => {
  const s = await start();
  t.after(s.stop);
  const project = path.join(s.claudeDir, 'projects', 'p');
  const subs = path.join(project, 's1', 'subagents');
  fs.mkdirSync(subs, { recursive: true });
  fs.writeFileSync(path.join(project, 's1.jsonl'), '');
  fs.writeFileSync(path.join(subs, 'agent-a1.meta.json'), line({ agentType: 'cleaner', description: 'tidy\u202e build' }));
  s.hook('Bash', { command: 'rm -rf build' }, { cwd: '/x/tree', agent_id: 'a1' });
  await s.until((d) => d.pending.length === 1);
  const { pending: [item], sessions: [session] } = await s.deck();
  assert.deepEqual([item.cwd, item.agentId], ['/x/tree', 'a1']);

  const page = claudePage(() => new Promise(() => {}));
  const head = (changes, from) => {
    const shown = { ...item, id: JSON.stringify([changes, from]), ...changes };
    vm.runInContext(`deck = ${line({ limits: {}, pending: [shown], sessions: [] })}`, page.context);
    const pin = page.context.document.createElement();
    page.context.drawPin(pin, { ...session, ...from });
    return pin.firstChild.firstChild.childNodes.slice(1).map((n) => n.textContent).filter(Boolean);
  };
  assert.deepEqual(head(), ['in /x/tree', 'asked by agent: tidy\\u202e build']);
  assert.deepEqual(head({}, { subagents: [{ id: 'a1', type: 'cleaner', description: '' }] }), ['in /x/tree', 'asked by agent: cleaner']);
  assert.deepEqual(head({}, { subagents: [] }), ['in /x/tree', 'asked by an agent']);
  assert.deepEqual(head({ cwd: '', agentId: null }), ['in /x/proj']);
  assert.deepEqual(head({ cwd: '', agentId: null }, { cwd: '' }), ['in an unknown folder']);
});

test('Claude page: keeps polling when the link drops after "Not paired"', async () => {
  const deck = { now: Date.now(), tz: 0, limits: {}, sessions: [], pending: [] };
  const replies = [200, 401, 0, 200];
  const page = claudePage(async () => {
    const status = replies.shift();
    if (!status) throw new Error('offline');
    return { ok: status === 200, status, json: async () => deck };
  });
  const next = () => page.timers.filter((t) => t.fn === page.context.poll).pop().fn();
  await new Promise((r) => setImmediate(r)); // the poll made on load
  await next();
  await next();
  assert.equal(page.byId('link').textContent, 'Link lost. Is the server running on the Mac?');
  await next();
  assert.equal(page.byId('link').hidden, true);
  assert.equal(page.byId('view').firstChild.className, 'deck');
});

test('Mac Deck page: the sheet holds the focus, and the sound toggles name their state', () => {
  const element = () => {
    const node = {
      childNodes: [],
      attributes: {},
      style: {},
      classList: { toggle() {} },
      get firstChild() { return node.childNodes[0]; },
      appendChild(child) { node.childNodes.push(child); },
      replaceChild(child, old) { node.childNodes[node.childNodes.indexOf(old)] = child; },
      setAttribute(name, value) { node.attributes[name] = value; },
      focus() { document.activeElement = node; },
    };
    return node;
  };
  const ids = {};
  const document = {
    getElementById: (id) => ids[id] || (ids[id] = element()),
    createElement: element,
    createElementNS: element,
    addEventListener() {},
  };
  const context = vm.createContext({ document, fetch: () => new Promise(() => {}), setTimeout() {}, setInterval() {} });
  vm.runInContext(fs.readFileSync(path.join(root, 'public', 'mac', 'app.js'), 'utf8'), context);

  const opener = element();
  opener.focus();
  context.ask('Sleep?', 'The Mac will sleep.', 'Sleep', () => assert.fail('cancelled, so nothing runs'));
  const [top, no] = ids.sheet.childNodes[0].childNodes;
  const [head, , yes] = top.childNodes;
  const key = (name) => document.onkeydown({ key: name, preventDefault() {} });
  assert.equal(head.id, 'sheet-title');
  assert.equal(document.activeElement, no);
  key('Tab');
  assert.equal(document.activeElement, yes);
  key('Tab');
  assert.equal(document.activeElement, no);
  key('Escape');
  assert.equal(ids.sheet.hidden, true);
  assert.equal(document.activeElement, opener);
  assert.equal(document.onkeydown, null);

  const sound = context.soundCard();
  const rounds = sound.card.childNodes[1].childNodes;
  const labels = () => [rounds[0], rounds[4]].map((b) => b.attributes['aria-label']);
  sound.draw({ volume: 40, muted: true, micOff: true });
  assert.deepEqual(labels(), ['Unmute sound', 'Turn the microphone on']);
  sound.draw({ volume: 40, muted: false, micOff: false });
  assert.deepEqual(labels(), ['Mute sound', 'Mute microphone']);
});

test('Mac Deck page: the Sessions tile counts the sessions that need you', async () => {
  const element = () => {
    const node = {
      childNodes: [],
      attributes: {},
      style: {},
      classList: { toggle() {} },
      get firstChild() { return node.childNodes[0]; },
      appendChild(child) { node.childNodes.push(child); },
      replaceChild(child, old) { node.childNodes[node.childNodes.indexOf(old)] = child; },
      setAttribute(name, value) { node.attributes[name] = value; },
    };
    return node;
  };
  const ids = {};
  const document = {
    visibilityState: 'visible',
    getElementById: (id) => ids[id] || (ids[id] = element()),
    createElement: element,
    createElementNS: element,
    addEventListener() {},
  };
  const state = { snip: [], apps: [], buttons: [], shortcuts: [], volume: 40, muted: false, micOff: false };
  let need = 0;
  let online = true;
  let asked = 0;
  const buzzed = [];
  const fetch = async (url) => {
    if (url === '/api/mac') return { status: 200, json: async () => state };
    asked += 1;
    if (!online) throw new Error('offline');
    const sessions = [{ state: 'working' }].concat(Array(need).fill({ state: 'needs_you' }));
    return { ok: true, json: async () => ({ sessions }) };
  };
  const context = vm.createContext({ document, fetch, navigator: { vibrate: (ms) => buzzed.push(ms) }, setTimeout() {}, clearTimeout() {}, setInterval() {} });
  vm.runInContext(fs.readFileSync(path.join(root, 'public', 'mac', 'app.js'), 'utf8'), context);
  await new Promise((r) => setImmediate(r)); // the load and the poll made at start

  const shows = () => {
    const [, apps] = ids.view.childNodes[ids.view.childNodes.length - 1].childNodes;
    const link = apps.childNodes[0];
    const badge = link.childNodes[2];
    return [badge.hidden ? null : badge.textContent, link.attributes['aria-label']];
  };
  assert.deepEqual(shows(), [null, 'Sessions']);
  need = 2;
  const first = context.poll();
  await context.poll();
  await first;
  assert.equal(asked, 2, 'no second request while one is in flight');
  assert.deepEqual(shows(), [2, 'Sessions, 2 need you']);
  context.build(state);
  assert.deepEqual(shows(), [2, 'Sessions, 2 need you']);
  online = false;
  await context.poll();
  assert.deepEqual(shows(), [null, 'Sessions']);
  online = true;
  await context.poll();
  assert.equal(buzzed.length, 1, 'once per rise, not again after a lost link');
  document.visibilityState = 'hidden';
  await context.poll();
  assert.equal(asked, 4);
});

test('Mac Deck page: refreshes while on screen, and leaves the error screen by itself', async () => {
  const element = () => {
    const node = {
      childNodes: [],
      attributes: {},
      style: {},
      classList: { toggle() {} },
      get firstChild() { return node.childNodes[0]; },
      appendChild(child) { node.childNodes.push(child); },
      replaceChild(child, old) { node.childNodes[node.childNodes.indexOf(old)] = child; },
      setAttribute(name, value) { node.attributes[name] = value; },
    };
    return node;
  };
  const ids = {};
  const document = {
    visibilityState: 'visible',
    getElementById: (id) => ids[id] || (ids[id] = element()),
    createElement: element,
    createElementNS: element,
    addEventListener() {},
  };
  const state = { snip: [], apps: [], buttons: [], shortcuts: [], volume: 40, muted: false, micOff: false };
  let online = false;
  let asked = 0;
  let tick;
  const fetch = async (url) => {
    if (url === '/api/mac') asked += 1;
    if (!online) throw new Error('offline');
    return { ok: true, status: 200, json: async () => (url === '/api/mac' ? { ...state } : { sessions: [] }) };
  };
  const context = vm.createContext({ document, fetch, navigator: {}, setTimeout() {}, clearTimeout() {},
    setInterval: (fn, ms) => { assert.equal(ms, 10000); tick = fn; } });
  vm.runInContext(fs.readFileSync(path.join(root, 'public', 'mac', 'app.js'), 'utf8'), context);
  const settle = () => new Promise((r) => setImmediate(r));
  const refresh = async () => { tick(); await settle(); };
  await settle();

  // The stand-in view keeps what textContent = '' would remove, so its length counts the builds.
  const view = () => ids.view.childNodes;
  await refresh();
  assert.deepEqual(view().map((n) => n.className), ['lost'], 'the error screen is built once');
  online = true;
  await context.poll();
  await settle();
  assert.deepEqual(view().map((n) => n.className), ['lost', 'side', 'side']);

  const mic = view()[1].childNodes[2].childNodes[1].childNodes[4];
  state.micOff = true;
  await refresh();
  assert.equal(mic.attributes['aria-label'], 'Turn the microphone on');
  assert.equal(view().length, 3, 'the same buttons are not rebuilt');

  state.shortcuts = ['New'];
  document.getElementById('sheet').hidden = false;
  await refresh();
  assert.equal(view().length, 3, 'not under an open sheet');
  ids.sheet.hidden = true;
  await refresh();
  assert.equal(view().length, 5);

  online = false;
  await refresh();
  assert.equal(document.getElementById('toast').textContent, undefined, 'a failed refresh says nothing');
  document.visibilityState = 'hidden';
  const before = asked;
  await refresh();
  assert.equal(asked, before);
});

const phoneKey = () => {
  const body = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]).toString('base64');
  return `ssh-ed25519 ${body}`;
};
const wifiSetup = (home) => writeWifi({ home, address: '192.0.2.7', cidr: '192.0.2.0/24', user: 'deck', port: 4747, publicKey: phoneKey() });

test('wifi device: taken from the Wi-Fi port, whatever its number', () => {
  const ports = (...list) => list.map(([name, device]) => `\nHardware Port: ${name}\nDevice: ${device}\nEthernet Address: 00:00:5e:00:53:01\n`).join('');
  assert.equal(wifiDevice(ports(['Wi-Fi', 'en0'], ['Thunderbolt Bridge', 'bridge0'])), 'en0');
  assert.equal(wifiDevice(ports(['Ethernet', 'en0'], ['Wi-Fi', 'en1'])), 'en1');
  assert.equal(wifiDevice(ports(['Ethernet', 'en0'], ['Thunderbolt Bridge', 'bridge0'])), null);
});

test('wifi key: only a bare public key is accepted, and it is locked to the dashboard', () => {
  const good = phoneKey();
  assert.equal(authorizedKey(`${good} me@phone\n`, '192.0.2.0/24', 4747),
    `from="192.0.2.0/24",restrict,port-forwarding,permitopen="localhost:4747",permitopen="127.0.0.1:4747" ${good} mac-deck-phone\n`);
  const home = tmp();
  for (const bad of ['', 'off', `command="x" ${good}`, `${good}\n${good}`, 'ssh-ed25519 AAAA', '-----BEGIN PRIVATE KEY-----', undefined]) {
    assert.throws(() => writeWifi({ home, address: '1.2.3.4', cidr: '1.2.3.0/24', user: 'u', port: 1, publicKey: bad }), /public key/);
  }
  assert.equal(wifiOn(home), false);
});

test('wifi sshd: key only, one user and address, nothing but the dashboard port, private files', () => {
  const home = tmp();
  const config = wifiSetup(home);
  const lines = fs.readFileSync(config, 'utf8').split('\n');
  // sshd takes the first value of a keyword, so each must appear exactly once.
  for (const [name, value] of [
    ['PasswordAuthentication', 'no'], ['KbdInteractiveAuthentication', 'no'], ['AllowUsers', 'deck'],
    ['ListenAddress', '192.0.2.7'], ['PermitOpen', 'localhost:4747 127.0.0.1:4747'], ['PermitListen', 'none'],
    ['PermitTTY', 'no'], ['ForceCommand', '/usr/bin/false'],
  ]) {
    assert.deepEqual(lines.filter((l) => l.split(/[\s=]/)[0].toLowerCase() === name.toLowerCase()), [`${name} ${value}`]);
  }
  assert.equal(lines.some((l) => /^\s*(match|include)\b/i.test(l)), false, 'nothing may override these');
  for (const file of [config, path.join(path.dirname(config), 'authorized_keys')]) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

const sshTools = ['/usr/sbin/sshd', '/usr/bin/ssh-keygen'];

test('wifi sshd: the real sshd accepts the config', { skip: !sshTools.every((f) => fs.existsSync(f)) && 'needs sshd and ssh-keygen' }, () => {
  const [sshd, keygen] = sshTools;
  const config = wifiSetup(tmp());
  execFileSync(keygen, ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(path.dirname(config), 'host_key')], { stdio: 'pipe' });
  execFileSync(sshd, ['-t', '-f', config], { stdio: 'pipe' });
});

test('phone link: adb reverse only without Wi-Fi, and a repeated error is logged once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = t.mock.method(console, 'error', () => {});
  const settle = () => new Promise((r) => setImmediate(r));
  const next = async () => {
    t.mock.timers.tick(10000);
    await settle();
  };
  const ran = [];
  let wifi = true;
  let broken = false;
  linkPhone(4747, async (args) => {
    ran.push(args.join(' '));
    if (broken) throw new Error('adb failed');
    return 'List of devices attached\n192.0.2.4:5555\tdevice\nBBB\tdevice\n';
  }, () => wifi);
  await settle();
  await next();
  assert.deepEqual(ran, []);

  wifi = false;
  await next();
  assert.deepEqual(ran, ['devices', '-s BBB reverse tcp:4747 tcp:4747']);

  broken = true;
  await next();
  await next();
  assert.equal(ran.length, 4, 'it keeps trying');
  // Node may print its own warning about mock timers through console.error too.
  assert.deepEqual(log.mock.calls.map((c) => c.arguments).filter(([first]) => first === 'phone link:'), [['phone link:', 'adb failed']]);
});

test('Terminal helper: switches mode by what the screen shows, keeps a draft, confirms a model switch', () => {
  const MODES = ['manual mode', 'accept edits', 'plan mode', 'auto mode', 'bypass permissions'];
  function helper({ cycle, mode = 0, box = '', dialog = false }) {
    const typed = [];
    const tab = { contents: () => (dialog && typed.length === 1
      ? 'Switch model?\n \u276f Yes, switch to Sonnet 5.6\n   No, go back\n'
      : `we said plan mode on\n\u276f earlier message\n\u276f\u00a0${box}\n\u2500\u2500\u2500\n  5h 9%\n  \u23f5\u23f5 ${MODES[cycle[mode]]} on (shift+tab)\n`) };
    const terminal = { doScript(keys) {
      typed.push(keys);
      mode = (mode + keys.split('\u001b[Z').length - 1) % cycle.length;
    } };
    const context = vm.createContext({ ObjC: { import() {} }, delay() {} });
    vm.runInContext(fs.readFileSync(new URL('./send-helper.js', import.meta.url), 'utf8'), context);
    context.find = () => tab;
    context.Application = () => Object.assign(terminal, { running: () => true });
    return { typed, act: (action, text) => { context.read = () => text; return context.act('/dev/ttys001', 'f', action); } };
  }
  const all = [0, 1, 2, 3];
  let h = helper({ cycle: all, mode: 3 });
  assert.equal(h.act('mode', ''), 'mode:auto');
  assert.deepEqual(h.typed, []);
  assert.equal(h.act('mode', 'plan'), 'mode:plan');
  assert.deepEqual(h.typed, ['\u001b[Z'.repeat(3)]);
  h = helper({ cycle: [0, 1, 2, 4, 3], mode: 2, box: 'half a thought' });
  assert.equal(h.act('mode', 'auto'), 'mode:auto', 'also when the session has one more mode');
  assert.ok(h.typed.every((keys) => keys.startsWith('\u0013')), 'a draft is set aside, not submitted');
  assert.equal(helper({ cycle: [0, 1, 2] }).act('mode', 'auto').startsWith('mode:'), true, 'stops when a mode is not offered');
  h = helper({ cycle: all, dialog: true });
  assert.equal(h.act('model', '/model sonnet'), 'done');
  assert.deepEqual(h.typed, ['\u001b[200~/model sonnet\u001b[201~', '']);
  assert.equal(helper({ cycle: all }).act('send', null), 'cancelled');
});

test('model, mode and clear: checked values only, and clear follows the new session', async (t) => {
  const sent = [];
  const agent = { status: 'idle', pid: 7 };
  const s = await start(agent, () => ({ cancel() {}, send: async (id, pid, text, action) => {
    sent.push([text, action]);
    if (text === '/clear') agent.sessionId = 's2';
    return action === 'mode' ? { ok: true, mode: text || 'auto' } : { ok: true };
  } }));
  t.after(s.stop);
  const post = async (body, headers = {}) => s.call('POST', '/api/control', {
    headers: { ...s.cookie, origin: s.origin, 'content-type': 'application/json', ...headers }, body: line({ sessionId: 's1', ...body }) });
  for (const bad of [{ action: 'model', value: 'opus\n!rm' }, { action: 'mode', value: 'bypass permissions' }, { action: 'x' }]) assert.equal((await post(bad)).status, 400);
  assert.equal((await post({ action: 'clear' }, { origin: 'http://evil' })).status, 403);
  assert.deepEqual(sent, []);
  assert.deepEqual((await post({ action: 'mode', value: '' })).body, { ok: true, mode: 'auto' });
  assert.deepEqual((await post({ action: 'model', value: 'sonnet' })).body, { ok: true });
  assert.deepEqual(sent, [['', 'mode'], ['/model sonnet', 'model']]);
  agent.status = 'busy';
  assert.match((await post({ action: 'clear' })).body.error, /Wait/);
  assert.equal((await post({ action: 'mode', value: 'plan' })).body.mode, 'plan');
  agent.status = 'idle';
  assert.deepEqual((await post({ action: 'clear' })).body, { ok: true, id: 's2' });
});

test('model names: from the transcript, readable, and not lost between reads', () => {
  assert.equal(data.modelName('claude-opus-5-6'), 'Opus 5.6');
  assert.equal(data.modelName('claude-sonnet-5-20270101'), 'Sonnet 5');
  assert.equal(data.modelName('claude-fable-5-2[1m]'), 'Fable 5.2');
  assert.equal(data.modelName('sonnet'), 'Sonnet');
  assert.equal(data.modelName('my-proxy'), 'my-proxy');
  assert.equal(data.modelName(undefined), '');
  const says = (model) => line({ type: 'assistant', message: { model, content: [] } });
  assert.equal(data.parseTranscript(`${says('claude-opus-5-6')}\n${says('<synthetic>')}`).model, 'claude-opus-5-6');
  assert.equal(data.parseTranscript('', new Map(), 'claude-opus-5-6').model, 'claude-opus-5-6');
});

test('a session is finished until it is looked at on the Mac or the phone', async (t) => {
  let input = 0;
  const agent = { status: 'idle', pid: 7 };
  const s = await start(agent, undefined, undefined, async () => input);
  t.after(s.stop);
  const state = async () => (await s.deck()).sessions[0].state;
  const file = (o) => {
    fs.mkdirSync(path.join(s.claudeDir, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(s.claudeDir, 'sessions', '7.json'), line(o));
  };
  assert.equal(await state(), 'idle');
  const end = Date.now() - 5000;
  file({ status: 'idle', statusUpdatedAt: end });
  assert.equal(await state(), 'idle', 'nothing asked yet');
  file({ status: 'idle', statusUpdatedAt: end, promptedAt: end - 9000 });
  input = end - 9000; // typing the question
  assert.equal(await state(), 'finished');
  input = end - 100;
  assert.equal(await state(), 'idle', 'stopped with a key on the Mac');
  input = end + 1000;
  assert.equal(await state(), 'idle', 'window clicked on the Mac');
  input = 0;
  assert.equal(await state(), 'finished');
  assert.equal((await s.call('GET', '/api/session/s1', { headers: s.cookie })).body.session.state, 'idle', 'opened on the phone');
  assert.equal(await state(), 'idle');
  file({ status: 'idle', statusUpdatedAt: Date.now() + 5000, promptedAt: end });
  assert.equal(await state(), 'finished', 'the next answer counts again');
});

test('terminal input: no tty is 0, a failed lookup is retried, gone pids are forgotten', async (t) => {
  let out;
  const looked = [];
  const statted = [];
  const lastInput = createTerminalInput({
    ps: async (pid) => {
      looked.push(pid);
      if (out === undefined) throw new Error('ps failed');
      return out;
    },
    stat: (file) => { statted.push(file); return { atimeMs: 5 }; },
  });
  for (const [pid, none] of [[1, ''], [2, '??\n']]) {
    out = none;
    assert.equal(await lastInput(pid), 0);
  }
  out = undefined;
  assert.equal(await lastInput(3), 0);
  assert.deepEqual(statted, []);
  out = 'ttys001\n';
  assert.equal(await lastInput(3), 5, 'the failure was not cached');
  out = 'ttys002\n';
  await lastInput(3);
  lastInput.keep([3]);
  await lastInput(3);
  lastInput.keep([]);
  await lastInput(3);
  assert.deepEqual(statted, ['/dev/ttys001', '/dev/ttys001', '/dev/ttys001', '/dev/ttys002']);
  assert.deepEqual(looked, [1, 2, 3, 3, 3]);

  const kept = [];
  const s = await start({}, undefined, undefined, Object.assign(async () => 0, { keep: (pids) => kept.push(pids) }));
  t.after(s.stop);
  await s.deck();
  assert.deepEqual(kept[0], [1], 'the server passes on the pids in the list');
});

test('Mac Deck: a tap runs only what the config file says', async (t) => {
  const ran = [];
  const configFile = path.join(tmp(), 'c.json');
  fs.writeFileSync(configFile, line({
    snip: [{ label: 'Snip', run: { app: 'Screenshot' } }], apps: ['Notes'],
    buttons: [{ label: 'Site', run: { open: 'https://x.test' } }, { label: 'Odd', run: { app: 'Missing' } }, { label: 'Copy', run: { keys: 'cmd+c' } }],
  }));
  let access = 'no-access';
  const s = await start({}, undefined, undefined, undefined, (home) => createMac({ home, configFile, exec: async (cmd, args) => {
    if (cmd === 'shortcuts') return 'Mine\n';
    if (args[1] === 'get volume settings') return 'output volume:40, input volume:0, alert volume:100, output muted:false\n';
    if (args.includes('Missing')) throw new Error('no such app');
    ran.push([cmd, ...args]);
    if (args.includes('keys')) fs.writeFileSync(args.at(-1), access);
    return '';
  } }));
  t.after(s.stop);
  const post = async (id, value, headers = {}) => s.call('POST', '/api/mac', {
    headers: { ...s.cookie, origin: s.origin, 'content-type': 'application/json', ...headers }, body: line({ id, value }) });

  const { body } = await s.call('GET', '/api/mac', { headers: s.cookie });
  assert.deepEqual([body.volume, body.muted, body.micOff, body.shortcuts], [40, false, true, ['Mine']]);
  assert.equal(JSON.stringify(body).includes('x.test'), false);
  assert.equal((await post('apps/Notes', undefined, { origin: 'http://evil' })).status, 403);
  assert.equal((await post('apps/Notes', undefined, { cookie: '' })).status, 401);
  assert.equal((await s.call('GET', '/api/mac/icon?app=../../key', { headers: s.cookie })).status, 404);
  for (const [id, value] of [['apps/Calculator'], ['shortcut/Other'], ['media/constructor'], ['volume', '1" & do shell script "x'], ['volume', 101], [undefined], [{}]]) {
    assert.equal((await post(id, value)).status, 400);
  }
  assert.match((await post('buttons/Odd')).body.error, /did not work/);
  assert.deepEqual(ran, []);

  assert.equal((await post('apps/Notes')).body.ok, true);
  assert.equal((await post('snip/Snip')).body.ok, true);
  assert.equal((await post('buttons/Site')).body.ok, true);
  assert.equal((await post('volume', 30)).body.ok, true);
  await post('mic');
  assert.deepEqual(ran, [['open', '-a', 'Notes'], ['open', '-a', 'Screenshot'], ['open', 'https://x.test'],
    ['osascript', '-e', 'set volume output volume 30 without output muted'], ['osascript', '-e', 'set volume input volume 50']]);
  assert.match((await post('buttons/Copy')).body.error, /Accessibility/);
  access = 'done';
  assert.deepEqual((await post('buttons/Copy')).body, { ok: true });
  assert.deepEqual(keyArgs('ctrl+cmd+shift+4'), ['keys', String(0x160000), '21']);
  assert.throws(() => keyArgs('cmd+q'));
});

test('Mac Deck: a mistake in the config file is named, for the page and for a tap', async () => {
  const configFile = path.join(tmp(), 'mac-deck.json');
  const mac = createMac({ home: tmp(), configFile, exec: async () => assert.fail('nothing may run') });
  const quiet = createMac({ home: tmp(), configFile, exec: async () => '' });
  const button = (run) => line({ buttons: [{ label: 'A', run }] });
  for (const [text, problem] of [
    ['{\n  "apps": [\n    "Notes",\n  ]\n}\n', 'not valid JSON near line 4'],
    ['{\n  "apps": [],\n}\n', 'not valid JSON near line 3'],
    ['null', 'must hold an object'],
    [line({ apps: 'Notes' }), 'apps must be a list'],
    [line({ snip: [{ run: { app: 'x' } }] }), 'snip entry 1 has no label'],
    [line({ apps: ['Notes', 'Notes'] }), 'apps has two "Notes"'],
    [line({ buttons: [{ label: 'Copy', run: { keys: 'cmd+c' } }, { label: 'Copy', run: { keys: 'cmd+v' } }] }), 'buttons has two "Copy"'],
    [button(undefined), 'buttons "A" needs one run action: app, open, project, keys, do'],
    [button({ app: 'x', do: 'lock' }), 'buttons "A" needs one run action: app, open, project, keys, do'],
    [button({ shell: 'x' }), 'buttons "A" needs one run action: app, open, project, keys, do'],
    [button({ app: 1 }), 'buttons "A": app must be text'],
    [button({ keys: 'cmd+q' }), 'buttons "A": unknown keys: cmd+q'],
    [button({ open: '-a Calculator' }), 'buttons "A": open must start with http://, https://, ~/ or /'],
    [button({ do: 'restart' }), 'buttons "A": do must be lock or sleep'],
  ]) {
    fs.writeFileSync(configFile, text);
    const error = `mac-deck.json: ${problem}`;
    assert.deepEqual(await quiet.state(), { error });
    assert.deepEqual(await mac.tap('buttons/A'), { error });
  }
  fs.rmSync(configFile);
  assert.deepEqual(await quiet.state(), { error: 'mac-deck.json: cannot be read' });
});

test('Mac Deck: the buttons in mac-deck.json are complete', async () => {
  const configFile = path.join(root, 'mac-deck.json');
  assert.equal((await createMac({ home: tmp(), configFile, exec: async () => '' }).state()).error, undefined);
  const c = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const icons = fs.readFileSync(path.join(root, 'public', 'mac', 'app.js'), 'utf8');
  for (const b of [...c.snip, ...c.buttons]) assert.ok(icons.includes(`\n  ${b.icon}: '`), b.label);
});
