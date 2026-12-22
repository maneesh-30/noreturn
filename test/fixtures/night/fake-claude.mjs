// A stand-in for `claude -p --output-format json`. FAKE_CLAUDE_MODE: ok | limit | flaky | hang | garbage | error.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
if (process.env.FAKE_CLAUDE_ARGS) writeFileSync(process.env.FAKE_CLAUDE_ARGS, JSON.stringify({ args: process.argv.slice(2), input }));
const mode = process.env.FAKE_CLAUDE_MODE ?? 'ok';
const reply = (result, isError = false) =>
  console.log(JSON.stringify({ type: 'result', is_error: isError, result, usage: { input_tokens: 3, output_tokens: 4 } }));

if (mode === 'ok') reply(`echo: ${input.length}`);
else if (mode === 'limit') {
  reply('Claude AI usage limit reached|1700000000', true);
  process.exit(1);
} else if (mode === 'error') {
  reply('something broke', true);
  process.exit(1);
} else if (mode === 'garbage') console.log('not json at all');
else if (mode === 'flaky') {
  const mark = process.env.FAKE_CLAUDE_MARK;
  if (existsSync(mark) && readFileSync(mark, 'utf8') === 'seen') reply('second try worked');
  else {
    writeFileSync(mark, 'seen');
    process.exit(1);
  }
} else if (mode === 'hang') setInterval(() => undefined, 1000);
