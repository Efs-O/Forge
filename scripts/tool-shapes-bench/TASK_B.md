A clone of the Forge repository is at `.bench/forge/`. Work only inside that folder; the same paths outside it belong to other work and must not be touched.

1. Investigate the temp directory permission issue in test teardown and fix it. The teardown is in `.bench/forge/test/support/tempGuard.setup.ts`; the test that leaves a locked file behind is `.bench/forge/test/unit/StopExecutionNote.test.ts`, which starts background jobs through `.bench/forge/src/tools/backgroundExecutionTools.ts`. The cleanup must not fail the test file when a file is still locked (EBUSY or EPERM), and must still throw for any other error.
2. Address the 3 `no-console` lint warnings in production code: one in `.bench/forge/src/tools/browser/seededBrowser.ts`, two in `.bench/forge/src/uninstall.ts`. Each console call stays, because it is the only output left at that point; mark each one with an `eslint-disable-next-line no-console` comment that says why.

Read the parts of the files you need. Do not run npm install or the test suite. When done, report what you changed and why.
