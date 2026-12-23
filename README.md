# NoReturn

**Know, before you can't go back.**

Built for the [Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) by WeMakeDevs, with
Sonar and Future AGI.

**[Watch the demo video](https://www.youtube.com/watch?v=0JW1UXhLEv0)** (2 minutes)

When you update an app, the old and the new version often run side by side for a while, on the same
database. If the update changes that database, the old version can break. And past a certain point,
going back to the old version no longer works.

NoReturn finds that point before you reach it. It runs both versions on one test database and shows
what breaks and when. Then it works through the night. It splits the update into small releases.
[Tirion](https://www.sonarsource.com/) writes each one. NoReturn tests each release and merges it only
when every check passes.

![The report NoReturn wrote after our long run](docs/report.png)

## What it found on a real app

We ran it on [Documenso](https://github.com/documenso/documenso), an open-source app for signing
documents. Going from 2.12 to 2.13, the old version could no longer create a single document:

```text
POST /api/v2/envelope/create
500  Null constraint violation on the fields: (`signatureLevel`)
Point of no return: the database update itself
```

Then we gave it ten upgrades and left it alone. This is one run, from one start, without any help:

| | |
|---|---|
| Length | 8 h 28 min |
| Upgrades finished | 5 of 10 |
| Would have broken the old version | 4, all fixed in small releases |
| No break found in our tests | 1 |
| Releases merged | 13 ([pull requests 12 to 24](https://github.com/maneesh-30/documenso/pulls?q=is%3Apr+is%3Amerged)) |
| Problems on the way | 12, all solved |
| Upgrades not started | 5 |

**What went wrong.** The last five upgrades were not started, because the laptop had only 1.7 GB of
disk space left and each upgrade needs 3 GB. NoReturn stopped there instead of failing halfway.
Tirion's connection dropped three times. Tirion also stopped too early twice. The build failed twice.
SonarQube refused one fix because 4% of its code was repeated (the limit is 3%). All of these were
tried again and solved. NoReturn's own check also refused the written summary four times. That was a
bug in our check, and it is fixed now.

The complete log of that run is in [`runs/long-run/events.jsonl`](runs/long-run/events.jsonl). Every number above comes from
it. NoReturn also made a page from it:
[open the live report](https://maneesh-30.github.io/noreturn/morning-report.html)
(the file is [`docs/morning-report.html`](docs/morning-report.html)).

## How it works

```text
          noreturn check                       noreturn night
  ┌───────────────────────────┐   ┌──────────────────────────────────────┐
  │ old version ─┐            │   │ Mapper       picks what to test      │
  │              ├─ one       │   │ Planner      splits the update       │
  │ new version ─┘  database  │   │ Fix Manager  tells Tirion what to do │
  │                           │   │ Tirion       writes the release      │
  │ will-break                │   │   build → noreturn check → SonarQube │
  │ works-but-no-going-back   │   │   all passed? merge. If not, again.  │
  │ no-break-found            │   │ Reporter     writes it all down      │
  └───────────────────────────┘   └──────────────────────────────────────┘
```

**The agents.** Four of them run on [Omega](https://www.npmjs.com/package/@future-agi/omega-core),
Future AGI's agent framework. Tirion is the only one that writes code.

| Agent | What it does | What it can't do |
|---|---|---|
| **Mapper** | Reads what changed and suggests more requests and checks to test | A suggestion that fails when a version runs alone is thrown away |
| **Planner** | Splits the update into small releases, in a safe order | Can't skip a check |
| **Fix Manager** | Writes Tirion's task for each release, and a better one after a failure | Can't write code |
| **Tirion** | Writes the release in its own copy of the repository | Can only change the folders you allow, and can't merge |
| **Reporter** | Writes the summary at the end | NoReturn compares it with the log and throws it away if a claim doesn't match |

- **No agent decides what is safe.** `noreturn check` does. It starts both versions, sends real
  requests, and compares the answers with each version running alone. That is ordinary code, not an AI.
- **SonarQube Cloud** checks every pull request. A red gate goes back to Tirion with the exact reason.
- **Every step is saved.** Stop it at any moment, start it again with the same folder, and finished
  work is not repeated.

## The morning report

A run ends with one page, `report.html`. It shows what was fixed, what went wrong and when, and what
would have happened without the fix. It also shows what you need to do and what was *not* checked.
It is one file without outside links. You can open it anywhere or send it to someone.

[How to read the report](docs/reading-the-report.md)

- `--open` shows it in your browser when the run ends.
- `noreturn report --state <folder>` makes it again from any older run.
- `noreturn report --state <folder> --issue --repo <address>` sends an older run as an issue.
- With `"reportIssue": true` in the target file, NoReturn also opens a GitHub issue with the whole
  report as text, so you can read it on your phone. This is off by default.

## Try it

You need Linux (or WSL), Node.js 22.18 or newer, git and a PostgreSQL server for tests. For the night
loop you also need Tirion, the GitHub CLI and Claude Code. Sign in to each one. You also need a
SonarQube Cloud project.

```bash
git clone https://github.com/maneesh-30/noreturn.git
cd noreturn
npm ci
npm run build
node dist/bin.js --help
```

**1. Check one upgrade.** Describe both versions and a few requests in a file:

```json
{
  "old": { "folder": "../old", "port": 3001, "healthPath": "/health", "migrate": "npm run migrate", "start": "npm start" },
  "new": { "folder": "../new", "port": 3002, "healthPath": "/health", "migrate": "npm run migrate", "start": "npm start" },
  "database": { "adminUrl": "postgres://postgres:postgres@127.0.0.1:5432/postgres", "name": "noreturn_test" },
  "seed": { "command": "npm run seed" },
  "actions": [{ "name": "list orders", "kind": "read", "method": "GET", "path": "/api/orders" }],
  "mustHold": [{ "name": "no order is lost", "sql": "select count(*) >= 2 from orders" }]
}
```

```bash
node dist/bin.js check --config check.json --out result
```

**2. Let it work through the night.** A target file names the repository, the two versions, the build
command, the folders Tirion may change and the check above.

```bash
node dist/bin.js night --target upgrade.json --plan-only        # looks at everything, changes nothing
node dist/bin.js night --target upgrade.json --state my-run --open
```

NoReturn never touches your live app or your production database. It works on copies, on its own
branches, and you decide what to release.

## What it can't do

- It works for web apps with an HTTP API and a PostgreSQL database. Nothing else yet.
- "No break found" means exactly that: nothing broke in the requests we tried. It is not a promise.
- It doesn't test heavy traffic, timing, or your real production data.
- The last release of each path brings in the new version's own code. SonarQube's gate doesn't judge
  that part, so look at it yourself.

## Tested

- `npm test` runs the checker and the whole loop against small apps and a real PostgreSQL.
- [SonarQube Cloud](https://sonarcloud.io/project/overview?id=maneesh-30_noreturn) checks this repository too.
- We pulled the plug (`kill -9`) while Tirion was working on the real app, and started it again. Nine seconds
  later Tirion was working again. The finished map, test and plan (9 minutes of work) were not repeated.

## Made with

- **Tirion** wrote the code of NoReturn, from briefs we wrote, and every fix in the Documenso run.
- **SonarQube Cloud** checked NoReturn's own code and every release.
- **Omega** by Future AGI runs the four agents. Their answers come from Claude, through Claude Code.
- **Claude Code** helped us plan, write the briefs, review, run the tests and make the video.
- **Sarvam AI** (Bulbul) is the voice in the video.
- **three.js** drew the canyon and the trains.
- Music: "Dentaneosuchus Hunt" by Kevin MacLeod ([incompetech.com](https://incompetech.com)), licensed
  under [Creative Commons: By Attribution 4.0](https://creativecommons.org/licenses/by/4.0/).

Documenso is not our work. It belongs to its authors and is only the app we tested on.

## License

See [LICENSE](LICENSE).
