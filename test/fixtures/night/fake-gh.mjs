// A stand-in for `gh`. It keeps pull requests in a JSON file and never touches the network.
// Usage: node fake-gh.mjs <state-file> pr list --head X ... | pr create --head X --base Y --title T --body B
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const [stateFile, ...rest] = process.argv.slice(2);
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { prs: [] };
// state.failures: how many of the next calls fail like a dropped connection.
if (state.failures > 0) {
  state.failures -= 1;
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
  console.error('error connecting to api.github.com: dial tcp: lookup api.github.com: no such host');
  process.exit(1);
}
const option = (name) => {
  const index = rest.indexOf(name);
  return index >= 0 ? rest[index + 1] : undefined;
};

if (rest[0] === 'auth' && rest[1] === 'status') {
  console.log('Logged in to github.com as the fake user');
} else if (rest[0] === 'pr' && rest[1] === 'list') {
  const head = option('--head');
  const found = state.prs.filter((pr) => pr.head === head).map((pr) => ({ number: pr.number, url: pr.url }));
  console.log(JSON.stringify(found));
} else if (rest[0] === 'pr' && rest[1] === 'create') {
  const number = state.prs.length + 1;
  const url = `https://example.invalid/pull/${number}`;
  state.prs.push({ number, url, head: option('--head'), base: option('--base'), title: option('--title'), body: option('--body') });
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
  console.log(url);
} else if (rest[0] === 'issue' && (rest[1] === 'create' || rest[1] === 'edit')) {
  // The text comes in through standard input (`--body-file -`).
  state.issues ??= [];
  const body = readFileSync(0, 'utf8');
  if (rest[1] === 'create') {
    const number = state.issues.length + 1;
    state.issues.push({ number, repo: option('--repo'), title: option('--title'), body, edits: 0 });
    writeFileSync(stateFile, JSON.stringify(state, null, 2));
    console.log(`https://example.invalid/issues/${number}`);
  } else {
    const issue = state.issues.find((item) => String(item.number) === rest.slice(2).find((arg) => /^\d+$/.test(arg)));
    if (issue === undefined) {
      console.error('fake gh: no such issue');
      process.exit(1);
    }
    Object.assign(issue, { title: option('--title'), body, edits: issue.edits + 1 });
    writeFileSync(stateFile, JSON.stringify(state, null, 2));
    console.log(`https://example.invalid/issues/${issue.number}`);
  }
} else {
  console.error(`fake gh does not know: ${rest.join(' ')}`);
  process.exit(1);
}
