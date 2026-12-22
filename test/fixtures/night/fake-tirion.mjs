// A stand-in for `tirion --prompt ...`. It never calls a model: it applies the edits a test script lists.
// FAKE_TIRION_SCRIPT: { "attempts": [ { "ops": [...], "killParent": false } ] }, the last entry repeats.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const at = args.indexOf('--prompt');
const prompt = at >= 0 ? args[at + 1] : '';
const dir = process.env.FAKE_TIRION_DIR;
const script = JSON.parse(readFileSync(process.env.FAKE_TIRION_SCRIPT, 'utf8'));
mkdirSync(dir, { recursive: true });
const counterFile = path.join(dir, 'count');
const count = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0;
writeFileSync(counterFile, String(count + 1));
appendFileSync(path.join(dir, 'prompts.jsonl'), `${JSON.stringify({ attempt: count + 1, cwd: process.cwd(), args, prompt })}\n`);
const entry = script.attempts[Math.min(count, script.attempts.length - 1)];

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
  console.log(JSON.stringify({ result: 'done' }));
  process.exit(entry.exit ?? 0);
}
