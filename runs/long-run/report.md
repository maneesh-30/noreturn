# NoReturn morning report

Targets: 10. A target that failed or was blocked did not stop the next one.

| Target | Status | Result | Detail |
| --- | --- | --- | --- |
| upgrade-2-12-to-2-13 | finished | no break found, or everything merged and checked | Finished. |
| upgrade-2-11-to-2-12 | finished | no break found, or everything merged and checked | Finished. |
| upgrade-2-11-to-2-13 | finished | no break found, or everything merged and checked | Finished. |
| upgrade-2-10-to-2-11 | finished | no break found, or everything merged and checked | Finished. |
| upgrade-2-12-to-2-14 | finished | no break found, or everything merged and checked | Finished. |
| upgrade-2-10-to-2-12 | not-started-low-disk | could not be tested | Not started: 1.7 GB free is below the 3 GB this target needs (minFreeGb). |
| upgrade-2-13-to-2-14 | not-started-low-disk | could not be tested | Not started: 1.7 GB free is below the 3 GB this target needs (minFreeGb). |
| upgrade-2-11-to-2-14 | not-started-low-disk | could not be tested | Not started: 1.7 GB free is below the 3 GB this target needs (minFreeGb). |
| upgrade-2-10-to-2-13 | not-started-low-disk | could not be tested | Not started: 1.7 GB free is below the 3 GB this target needs (minFreeGb). |
| upgrade-2-10-to-2-14 | not-started-low-disk | could not be tested | Not started: 1.7 GB free is below the 3 GB this target needs (minFreeGb). |

## Target upgrade-2-12-to-2-13

- map: mapped. 0 extra request(s) and 1 extra check(s) kept; 4 thrown away.
- baseline: will-break. Found 7 failure(s) that did not happen when each version ran alone, once the old and new versions shared the database.
- plan: planned. tolerate-new-status-and-level -> add-signature-level-with-default -> adopt-new-version
- release-1: merged. Read CANCELLED status and signatureLevel without writing them: merged c1aaa670d8 into safe/2.12-to-2.13 after 3 attempt(s).
- release-2: merged. Add signatureLevel column with a database default and write it: merged 02efd16caf into safe/2.12-to-2.13 after 1 attempt(s).
- release-3: merged. Adopt the new version with cancel and signature levels: merged 7d83b00594 into safe/2.12-to-2.13 after 1 attempt(s). The new version's own code came in through a git merge (git merge --no-ff -X theirs). It was not judged by our SonarQube gate. The gate judged only what Tirion changed after the merge.
- final: no-break-found. new version 40d20ad068 is part of safe/2.12-to-2.13; files that differ from it (11): apps/remix/app/routes/_recipient+/sign.$token+/_index.tsx, packages/lib/server-only/envelope-attachment/create-attachment.ts, packages/lib/server-only/envelope-attachment/delete-attachment.ts, packages/lib/server-only/envelope-attachment/update-attachment.ts, packages/lib/server-only/envelope/orphan-envelopes.ts, packages/prisma/migrations/20260525103410_add_signature_level_and_csc_tables/migration.sql, packages/prisma/migrations/20260616120000_add_cancelled_document_status/migration.sql, packages/prisma/migrations/20260616120000_add_signature_level_and_cancelled_status/migration.sql, packages/prisma/schema.prisma, packages/trpc/server/document-router/get-inbox-count.ts, packages/trpc/server/envelope-router/signing-status-envelope.ts; old -> release 1: no-break-found; release 1 -> release 2: no-break-found; release 2 -> release 3: no-break-found

### Recorded facts

| Time | Step | Result | Detail |
| --- | --- | --- | --- |
| 2026-12-23T06:21:26.373Z | map | mapped | 0 extra request(s) and 1 extra check(s) kept; 4 thrown away. |
| 2026-12-23T06:24:22.432Z | baseline | will-break | Found 7 failure(s) that did not happen when each version ran alone, once the old and new versions shared the database. |
| 2026-12-23T06:24:34.227Z | plan | planned | tolerate-new-status-and-level -> add-signature-level-with-default -> adopt-new-version |
| 2026-12-23T06:56:14.599Z | release-1 | merged | Read CANCELLED status and signatureLevel without writing them: merged c1aaa670d8 into safe/2.12-to-2.13 after 3 attempt(s). |
| 2026-12-23T07:16:29.806Z | release-2 | merged | Add signatureLevel column with a database default and write it: merged 02efd16caf into safe/2.12-to-2.13 after 1 attempt(s). |
| 2026-12-23T07:37:02.345Z | release-3 | merged | Adopt the new version with cancel and signature levels: merged 7d83b00594 into safe/2.12-to-2.13 after 1 attempt(s). The new version's own code came in through a git merge (git merge --no-ff -X theirs). It was not judged by our SonarQube gate. The gate judged only what Tirion changed after the merge. |
| 2026-12-23T07:51:28.653Z | final | no-break-found | new version 40d20ad068 is part of safe/2.12-to-2.13; files that differ from it (11): apps/remix/app/routes/_recipient+/sign.$token+/_index.tsx, packages/lib/server-only/envelope-attachment/create-attachment.ts, packages/lib/server-only/envelope-attachment/delete-attachment.ts, packages/lib/server-only/envelope-attachment/update-attachment.ts, packages/lib/server-only/envelope/orphan-envelopes.ts, packages/prisma/migrations/20260525103410_add_signature_level_and_csc_tables/migration.sql, packages/prisma/migrations/20260616120000_add_cancelled_document_status/migration.sql, packages/prisma/migrations/20260616120000_add_signature_level_and_cancelled_status/migration.sql, packages/prisma/schema.prisma, packages/trpc/server/document-router/get-inbox-count.ts, packages/trpc/server/envelope-router/signing-status-envelope.ts; old -> release 1: no-break-found; release 1 -> release 2: no-break-found; release 2 -> release 3: no-break-found |

### Not tested

- Anything outside the configured requests, the Mapper's kept proposals and the must-hold checks.
- Concurrent traffic, load and timing.
- The real production data and the real deployment steps.
- Releases were tried one at a time against the lab database, not against production.

## Target upgrade-2-11-to-2-12

- map: mapped. 4 extra request(s) and 2 extra check(s) kept; 6 thrown away.
- baseline: will-break. Found 4 failure(s) that did not happen when each version ran alone, once the old and new versions shared the database.
- plan: planned. claim-columns-with-defaults -> add-new-tables -> adopt-new-version
- release-1: merged. Add claim columns with database defaults: merged de447966a6 into safe/2.11-to-2.12 after 1 attempt(s).
- release-2: merged. Add email transport and monthly stat tables: merged 3b94a1d2e9 into safe/2.11-to-2.12 after 1 attempt(s).
- release-3: merged. Adopt the new version: merged d5613c84b3 into safe/2.11-to-2.12 after 2 attempt(s). The new version's own code came in through a git merge (git merge --no-ff -X theirs). It was not judged by our SonarQube gate. The gate judged only what Tirion changed after the merge.
- final: no-break-found. new version 9b59f1a273 is part of safe/2.11-to-2.12; files that differ from it (10): packages/prisma/migrations/20260508000000_add_claim_columns_with_defaults/migration.sql, packages/prisma/migrations/20260529132406_add_org_rate_limits/migration.sql, packages/prisma/migrations/20260603015431_add_email_reports_stat/migration.sql, packages/prisma/migrations/20260604143030_add_email_transport_and_monthly_stat_tables/migration.sql, packages/prisma/migrations/20260604143030_add_email_transports/migration.sql, packages/prisma/migrations/20260604143031_add_org_rate_limits/migration.sql, packages/prisma/migrations/20260604143032_add_email_reports_stat/migration.sql, packages/prisma/migrations/20260604143033_add_email_transports/migration.sql, packages/prisma/schema.prisma, packages/prisma/types/types.d.ts; old -> release 1: no-break-found; release 1 -> release 2: no-break-found; release 2 -> release 3: no-break-found

### Recorded facts

| Time | Step | Result | Detail |
| --- | --- | --- | --- |
| 2026-12-23T07:54:19.493Z | map | mapped | 4 extra request(s) and 2 extra check(s) kept; 6 thrown away. |
| 2026-12-23T07:56:45.902Z | baseline | will-break | Found 4 failure(s) that did not happen when each version ran alone, once the old and new versions shared the database. |
| 2026-12-23T07:57:02.221Z | plan | planned | claim-columns-with-defaults -> add-new-tables -> adopt-new-version |
| 2026-12-23T08:17:06.811Z | release-1 | merged | Add claim columns with database defaults: merged de447966a6 into safe/2.11-to-2.12 after 1 attempt(s). |
| 2026-12-23T08:39:25.434Z | release-2 | merged | Add email transport and monthly stat tables: merged 3b94a1d2e9 into safe/2.11-to-2.12 after 1 attempt(s). |
| 2026-12-23T09:11:48.819Z | release-3 | merged | Adopt the new version: merged d5613c84b3 into safe/2.11-to-2.12 after 2 attempt(s). The new version's own code came in through a git merge (git merge --no-ff -X theirs). It was not judged by our SonarQube gate. The gate judged only what Tirion changed after the merge. |
| 2026-12-23T09:26:31.612Z | final | no-break-found | new version 9b59f1a273 is part of safe/2.11-to-2.12; files that differ from it (10): packages/prisma/migrations/20260508000000_add_claim_columns_with_defaults/migration.sql, packages/prisma/migrations/20260529132406_add_org_rate_limits/migration.sql, packages/prisma/migrations/20260603015431_add_email_reports_stat/migration.sql, packages/prisma/migrations/20260604143030_add_email_transport_and_monthly_stat_tables/migration.sql, packages/prisma/migrations/20260604143030_add_email_transports/migration.sql, packages/prisma/migrations/20260604143031_add_org_rate_limits/migration.sql, packages/prisma/migrations/20260604143032_add_email_reports_stat/migration.sql, packages/prisma/migrations/20260604143033_add_email_transports/migration.sql, packages/prisma/schema.prisma, packages/prisma/types/types.d.ts; old -> release 1: no-break-found; release 1 -> release 2: no-break-found; release 2 -> release 3: no-break-found |

### Not tested

- Anything outside the configured requests, the Mapper's kept proposals and the must-hold checks.
- Concurrent traffic, load and timing.
- The real production data and the real deployment steps.
- Releases were tried one at a time against the lab database, not against production.

## Target upgrade-2-11-to-2-13

- map: mapped. 0 extra request(s) and 1 extra check(s) kept; 2 thrown away.
- baseline: will-break. Found 12 failure(s) that did not happen when each version ran alone, once the old and new versions shared the database.
- plan: planned. read-cancelled-status -> default-signature-level -> keep-organisation-on-signup -> adopt-new-version
- release-1: merged. Tolerate the CANCELLED document status: merged 0b744be353 into safe/2.11-to-2.13 after 1 attempt(s).
- release-2: merged. Give envelope signature level a database default: merged 068d31383e into safe/2.11-to-2.13 after 1 attempt(s).
- release-3: merged. Keep sign-up creating an organisation on the updated database: merged 6f401a33a0 into safe/2.11-to-2.13 after 1 attempt(s).
- release-4: merged. Adopt the new version: merged beeb672122 into safe/2.11-to-2.13 after 3 attempt(s). The new version's own code came in through a git merge (git merge --no-ff -X theirs). It was not judged by our SonarQube gate. The gate judged only what Tirion changed after the merge.
- final: no-break-found. new version 40d20ad068 is part of safe/2.11-to-2.13; files that differ from it (8): packages/prisma/migrations/20260525103410_add_signature_level_and_csc_tables/migration.sql, packages/prisma/migrations/20260529132406_add_org_rate_limits/migration.sql, packages/prisma/migrations/20260604143030_add_email_transports/migration.sql, packages/prisma/migrations/20260616120000_add_cancelled_document_status/migration.sql, packages/prisma/migrations/20260620120000_add_envelope_signature_level/migration.sql, packages/prisma/migrations/20260625120000_add_claim_limits_and_email_transport/migration.sql, packages/prisma/schema.prisma, packages/prisma/types/types.d.ts; old -> release 1: no-break-found; release 1 -> release 2: no-break-found; release 2 -> release 3: no-break-found; release 3 -> release 4: no-break-found

### Recorded facts

| Time | Step | Result | Detail |
| --- | --- | --- | --- |
| 2026-12-23T09:30:08.445Z | map | mapped | 0 extra request(s) and 1 extra check(s) kept; 2 thrown away. |
| 2026-12-23T09:34:24.380Z | baseline | will-break | Found 12 failure(s) that did not happen when each version ran alone, once the old and new versions shared the database. |
| 2026-12-23T09:34:40.624Z | plan | planned | read-cancelled-status -> default-signature-level -> keep-organisation-on-signup -> adopt-new-version |
| 2026-12-23T09:56:14.271Z | release-1 | merged | Tolerate the CANCELLED document status: merged 0b744be353 into safe/2.11-to-2.13 after 1 attempt(s). |
| 2026-12-23T10:20:17.713Z | release-2 | merged | Give envelope signature level a database default: merged 068d31383e into safe/2.11-to-2.13 after 1 attempt(s). |
| 2026-12-23T10:50:15.331Z | release-3 | merged | Keep sign-up creating an organisation on the updated database: merged 6f401a33a0 into safe/2.11-to-2.13 after 1 attempt(s). |
| 2026-12-23T11:30:30.894Z | release-4 | merged | Adopt the new version: merged beeb672122 into safe/2.11-to-2.13 after 3 attempt(s). The new version's own code came in through a git merge (git merge --no-ff -X theirs). It was not judged by our SonarQube gate. The gate judged only what Tirion changed after the merge. |
| 2026-12-23T11:52:10.064Z | final | no-break-found | new version 40d20ad068 is part of safe/2.11-to-2.13; files that differ from it (8): packages/prisma/migrations/20260525103410_add_signature_level_and_csc_tables/migration.sql, packages/prisma/migrations/20260529132406_add_org_rate_limits/migration.sql, packages/prisma/migrations/20260604143030_add_email_transports/migration.sql, packages/prisma/migrations/20260616120000_add_cancelled_document_status/migration.sql, packages/prisma/migrations/20260620120000_add_envelope_signature_level/migration.sql, packages/prisma/migrations/20260625120000_add_claim_limits_and_email_transport/migration.sql, packages/prisma/schema.prisma, packages/prisma/types/types.d.ts; old -> release 1: no-break-found; release 1 -> release 2: no-break-found; release 2 -> release 3: no-break-found; release 3 -> release 4: no-break-found |

### Not tested

- Anything outside the configured requests, the Mapper's kept proposals and the must-hold checks.
- Concurrent traffic, load and timing.
- The real production data and the real deployment steps.
- Releases were tried one at a time against the lab database, not against production.

## Target upgrade-2-10-to-2-11

Morning report, 23 December 2026

Two steps ran. Neither one failed.

Map step (about 12:01 UTC)
- The map step finished with status "mapped".
- It kept 2 extra requests and 2 extra checks.
- It threw away 5.

Baseline step (about 12:04 UTC)
- The baseline step ended with "no break found".
- This means the requests and checks that were run did not find a break.
- It does not mean nothing is broken. Nothing was claimed beyond what was run.

What was not tested
- The facts point to a "what was not tested" section. That section is not in the recorded facts, so the list is not known.
- I cannot say which parts of the app were left out.

What needs a person
- No step failed, was blocked, or is waiting for SonarQube, according to the recorded facts.
- A person should find the "what was not tested" list. Without it, the coverage of this run is not clear.
- A person may also want to check why 5 requests and checks were thrown away. The facts give no reason.

Not known
- How many requests and checks ran in the baseline step.
- Whether any SonarQube check was part of this run.

### Recorded facts

| Time | Step | Result | Detail |
| --- | --- | --- | --- |
| 2026-12-23T12:01:02.149Z | map | mapped | 2 extra request(s) and 2 extra check(s) kept; 5 thrown away. |
| 2026-12-23T12:04:38.749Z | baseline | no-break-found | No break found by the requests and checks that were run. Nothing was claimed beyond that; see what was not tested. |

### Not tested

- Anything outside the configured requests, the Mapper's kept proposals and the must-hold checks.
- Concurrent traffic, load and timing.
- The real production data and the real deployment steps.
- Releases were tried one at a time against the lab database, not against production.

## Target upgrade-2-12-to-2-14

- map: mapped. 0 extra request(s) and 0 extra check(s) kept; 3 thrown away.
- baseline: will-break. Found 7 failure(s) that did not happen when each version ran alone, once the old and new versions shared the database.
- plan: planned. keep-signature-level-default -> read-cancelled-status -> adopt-new-version
- release-1: merged. Add signatureLevel column with a database default: merged 8dda071d64 into safe/2.12-to-2.14 after 1 attempt(s).
- release-2: merged. Understand the CANCELLED document status, without writing it: merged 0c0658a6f3 into safe/2.12-to-2.14 after 1 attempt(s).
- release-3: merged. Adopt the new version: merged 9f4616326c into safe/2.12-to-2.14 after 1 attempt(s). The new version's own code came in through a git merge (git merge --no-ff -X theirs). It was not judged by our SonarQube gate. The gate judged only what Tirion changed after the merge.
- final: no-break-found. new version 037170f625 is part of safe/2.12-to-2.14; files that differ from it (8): apps/remix/app/routes/_authenticated+/t.$teamUrl+/documents._index.tsx, apps/remix/app/routes/_recipient+/sign.$token+/_index.tsx, apps/remix/server/api/files/files.helpers.ts, packages/lib/server-only/envelope/get-envelope-for-recipient-signing.ts, packages/prisma/migrations/20260525103410_add_signature_level_and_csc_tables/migration.sql, packages/prisma/migrations/20260605000000_add_envelope_signature_level/migration.sql, packages/prisma/migrations/20260616120000_add_cancelled_document_status/migration.sql, packages/prisma/migrations/20260622120000_add_recipient_reminder_count/migration.sql; old -> release 1: no-break-found; release 1 -> release 2: no-break-found; release 2 -> release 3: no-break-found

### Recorded facts

| Time | Step | Result | Detail |
| --- | --- | --- | --- |
| 2026-12-23T12:12:27.512Z | map | mapped | 0 extra request(s) and 0 extra check(s) kept; 3 thrown away. |
| 2026-12-23T12:16:00.479Z | baseline | will-break | Found 7 failure(s) that did not happen when each version ran alone, once the old and new versions shared the database. |
| 2026-12-23T12:16:18.606Z | plan | planned | keep-signature-level-default -> read-cancelled-status -> adopt-new-version |
| 2026-12-23T12:42:20.006Z | release-1 | merged | Add signatureLevel column with a database default: merged 8dda071d64 into safe/2.12-to-2.14 after 1 attempt(s). |
| 2026-12-23T13:28:55.536Z | release-2 | merged | Understand the CANCELLED document status, without writing it: merged 0c0658a6f3 into safe/2.12-to-2.14 after 1 attempt(s). |
| 2026-12-23T14:23:14.895Z | release-3 | merged | Adopt the new version: merged 9f4616326c into safe/2.12-to-2.14 after 1 attempt(s). The new version's own code came in through a git merge (git merge --no-ff -X theirs). It was not judged by our SonarQube gate. The gate judged only what Tirion changed after the merge. |
| 2026-12-23T14:46:47.762Z | final | no-break-found | new version 037170f625 is part of safe/2.12-to-2.14; files that differ from it (8): apps/remix/app/routes/_authenticated+/t.$teamUrl+/documents._index.tsx, apps/remix/app/routes/_recipient+/sign.$token+/_index.tsx, apps/remix/server/api/files/files.helpers.ts, packages/lib/server-only/envelope/get-envelope-for-recipient-signing.ts, packages/prisma/migrations/20260525103410_add_signature_level_and_csc_tables/migration.sql, packages/prisma/migrations/20260605000000_add_envelope_signature_level/migration.sql, packages/prisma/migrations/20260616120000_add_cancelled_document_status/migration.sql, packages/prisma/migrations/20260622120000_add_recipient_reminder_count/migration.sql; old -> release 1: no-break-found; release 1 -> release 2: no-break-found; release 2 -> release 3: no-break-found |

### Not tested

- Anything outside the configured requests, the Mapper's kept proposals and the must-hold checks.
- Concurrent traffic, load and timing.
- The real production data and the real deployment steps.
- Releases were tried one at a time against the lab database, not against production.

## Target upgrade-2-10-to-2-12

Not started: 1.7 GB free is below the 3 GB this target needs (minFreeGb).

## Target upgrade-2-13-to-2-14

Not started: 1.7 GB free is below the 3 GB this target needs (minFreeGb).

## Target upgrade-2-11-to-2-14

Not started: 1.7 GB free is below the 3 GB this target needs (minFreeGb).

## Target upgrade-2-10-to-2-13

Not started: 1.7 GB free is below the 3 GB this target needs (minFreeGb).

## Target upgrade-2-10-to-2-14

Not started: 1.7 GB free is below the 3 GB this target needs (minFreeGb).
