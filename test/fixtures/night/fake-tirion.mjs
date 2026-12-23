// A stand-in for `tirion --prompt ...`. It never calls a model: it applies the edits a test script lists.
// An entry may set `unfinished: true`: the fake ends its own turn as incomplete (exit 1) after applying its ops.
// FAKE_TIRION_SCRIPT: { "attempts": [ { "ops": [...], "killParent": false } ], "byRelease": { "<id>": [ ... ] } }, the last entry repeats.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const at = args.indexOf('--prompt');
const prompt = at >= 0 ? args[at + 1] : '';
const dir = process.env.FAKE_TIRION_DIR;
const script = JSON.parse(readFileSync(process.env.FAKE_TIRION_SCRIPT, 'utf8'));
mkdirSync(dir, { recursive: true });
// A release listed in `byRelease` has its own list of attempts and its own counter; any other release
// walks `attempts`. The id is read from the first line of the task: Release "Title" (id).
const releaseId = /^Release ".*" \(([a-z0-9-]+)\)\./.exec(prompt)?.[1];
const own = releaseId === undefined ? undefined : script.byRelease?.[releaseId];
const counterFile = path.join(dir, own === undefined ? 'count' : `count-${releaseId}`);
const count = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0;
writeFileSync(counterFile, String(count + 1));
appendFileSync(path.join(dir, 'prompts.jsonl'), `${JSON.stringify({ attempt: count + 1, release: releaseId, cwd: process.cwd(), args, prompt })}\n`);
const list = own ?? script.attempts;
const entry = list[Math.min(count, list.length - 1)];

if (entry.transient) {
  // The connection dropped before Tirion did any work.
  console.error(entry.transient);
  process.exit(1);
} else if (entry.killParent) {
  // Simulates `kill -9` of the night run in the middle of a fix, and then hangs like a stuck child.
  writeFileSync(path.join(dir, 'hung.pid'), String(process.pid));
  process.kill(process.ppid, 'SIGKILL');
  setInterval(() => undefined, 1000);
} else {
  for (const op of entry.ops ?? []) {
    if (op.replace) {
      const file = path.resolve(op.replace.path);
      const text = readFileSync(file, 'utf8');
      // An edit that is already in place (a repeated attempt) is left alone.
      if (text.includes(op.replace.search)) writeFileSync(file, text.replace(op.replace.search, op.replace.replace));
    } else if (op.copy) {
      copyFileSync(op.copy.from, path.resolve(op.copy.to));
    } else if (op.write) {
      mkdirSync(path.dirname(path.resolve(op.write.path)), { recursive: true });
      writeFileSync(path.resolve(op.write.path), op.write.content);
    } else if (op.remove) {
      rmSync(path.resolve(op.remove), { force: true });
    }
  }
  // `unfinished`: Tirion ends its own turn, like "Completion recovery stopped", with exit code 1.
  const out = entry.unfinished
    ? { outcome: { status: 'incomplete', incomplete_reason: 'recovery_exhausted' }, exit_code: 1, final_text: 'Completion recovery stopped: the check still fails after one request' }
    : { result: 'done' };
  console.log(JSON.stringify(out));
  process.exit(entry.exit ?? (entry.unfinished ? 1 : 0));
}
