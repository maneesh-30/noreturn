# How to read the report

A run ends with one page, `report.html`. Here is an [example](morning-report.html) from a real run.
Download it and open it in your browser.

**Start with "Your turn".** It tells you what to do now.

## Your turn

**Nothing has gone to your live app. That is your decision.**

Under this line is your task list. In the example:

1. Review the four upgrade paths. Go through the releases of each path in order.
2. Look twice at the last release of each path. It brings in the new version's own code.
   The SonarQube gate did not judge that code.
3. Free some disk space and start NoReturn again with the same state folder. Five upgrades
   were not started. Finished work is not repeated.

## The headline

The big sentence at the top is the result of the whole run. The line above it shows the date,
the start and end time, and how long the run took.

## The board

The board has one row for each upgrade that started. Upgrades that were not started for the same
reason share one row.

- **READY**: the upgrade broke something, NoReturn fixed it, and it is ready for your review.
  **READY does not mean released.** "Merged" means merged into the release branch of the run,
  not into your live app.
- **NO BREAK**: nothing broke in the tests that were run. It is not a promise.
- **NOT STARTED**: NoReturn did not work on this upgrade. The row says why when the run recorded
  a reason.

You may also see **NEEDS YOU** or **NOT FINISHED**. NEEDS YOU means a person has to act.
NOT FINISHED means the work on that upgrade has not ended.

The **pull request numbers** are links to the small releases of that upgrade.

## The problems list

This list shows what went wrong during the run, in order, and how each problem ended. The heading
tells you if all were solved. A long list with "all solved" leaves you nothing to fix there.

## The morning you didn't have

This shows what a direct upgrade would have done to the old version. It gives the request that
failed, the error, and the **point of no return**: after it, going back no longer works.

The page shows one break as an example. Other upgrades may have broken too.

## Not checked

This is what the report cannot promise:

- Anything outside the configured requests, the Mapper's kept proposals and the must-hold checks.
- Concurrent traffic, load and timing.
- The real production data and the real deployment steps.
- Releases were tried one at a time against the lab database, not against production.

Read this before you release.
