// PermissionRequest hook: hand the prompt to Claude Deck and print the phone's decision.
// Any problem means exit 0 with no output, so the Mac dialog behaves as if this did not exist.
// node:http, not fetch: fetch gives up after 5 minutes and this has to wait as long as needed.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.on('uncaughtException', () => process.exit(0));

const home = process.env.DECK_HOME || path.join(os.homedir(), '.claude-deck');
const port = Number(process.env.DECK_PORT) || 4747;
const input = fs.readFileSync(0);
const key = fs.readFileSync(path.join(home, 'key'), 'utf8').trim();

const req = http.request({
  host: '127.0.0.1',
  port,
  method: 'POST',
  path: '/hook',
  headers: { 'content-type': 'application/json', 'x-deck-key': key },
}, (res) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('error', () => {});
  res.on('end', () => {
    if (res.statusCode !== 200 || !res.complete) return;
    const text = Buffer.concat(chunks).toString('utf8');
    if (JSON.parse(text).hookSpecificOutput) process.stdout.write(text);
  });
});
req.on('error', () => {});
req.end(input);
