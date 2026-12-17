# CLAUDE.md

Guidance for Claude (and people) working in this repository. Read `README.md` for the feature overview.

## What this is

A mobile-first, offline-capable time tracking PWA for a freelancer: entries per client/project with hourly rates,
billing status and invoice data; a timer; reports; Excel import of historical sheets; master-file export; optional
cloud sync to a Supabase (PostgreSQL) project. Published to GitHub Pages from `main`.

Planned next: invoice generation (PDF / e-mail / ERP export) and analysis. Done: Upwork integration (see
`docs/plans/upwork-integration.md`), other income (`src/db/income.ts`) and the monthly hours report (`src/lib/monthlyReport.ts`, built like the
customer statement: pure data, then Excel and PDF renderers; hours exact and rounded to whole hours per row, the
rounded total being the sum of the rounded rows).

## Workflow rules

- **Never push to `main`.** Every push to `main` deploys the live app. Work on a branch, open a pull request, let CI
  pass, and the repository owner merges.
- Before pushing, run what CI runs: `npm run lint`, `npm test`, `npm run build`. Run `npm run e2e` when UI flows
  change (Playwright, Chromium; in the cloud container set `PLAYWRIGHT_CHROMIUM_PATH=/opt/pw-browsers/chromium`).
- Keep pull requests focused: one feature or fix per PR, with tests for new logic.
- Commit messages: short imperative subject, body explaining why when it is not obvious.
- A follow-up after a merged PR starts from a fresh `main`; never stack commits on merged history.

## Privacy rules

- The repository is **public**. Never commit client data: no Excel sheets, no backups, no exports, no screenshots
  with client names. `backups/`, `data/`, `Master*.xlsx` and `time-tracking-backup*.json` are git-ignored on
  purpose; keep it that way.
- Test fixtures are synthetic (`tests/unit/fixtures.ts` builds workbooks in memory). Do not add real files as
  fixtures.
- The Supabase publishable key in `.env` is meant to be public; the service-role key and database password are
  not and must never appear in the repository.

## Architecture

```
src/db        Dexie (IndexedDB) schema v5, types, repository functions (entries, timer, billing, reporting,
              other income in income.ts)
src/sync      cloud sync: engine (pull then push), remote interface + Supabase implementation, React hook
src/lib       pure helpers: time/money, periods, customer summary (statement.ts), Excel import & master export and
              summary workbook (ExcelJS, lazy-loaded), PDF summary (pdf/, pdfmake lazy-loaded), JSON backup,
              upwork/ (import of Upwork pulls: contracts, daily time, transaction ledger)
src/pages     Timer, Entries, Entry form, Reports, Monthly hours report (→ Excel/PDF), Employer's report (→ XML/EDS), Summary (customer summary →
              Excel/PDF), Other income (rows from the finance app, add/edit by hand), Clients, Data, Upwork payouts and milestones
src/components Bottom navigation, client/project picker, toast, cloud sync card
scripts       merge-excel.ts: consolidate historical workbooks from the command line (same importer as the app);
              upwork-merge.ts: merge several Upwork pull files; upwork-assemble.ts: raw connector responses → import
              file; upwork-ingest.ts: unattended import into the cloud database (docs/automation/upwork-daily.md)
supabase      schema.sql: cloud tables, row level security, synced_at trigger, entries_report view;
              functions/send-mail: Edge Function that e-mails documents through the owner's SMTP mailbox;
              functions/eds: Edge Function that sends the employer's report to the VID EDS API
tests/unit    vitest (fake-indexeddb); tests/e2e: Playwright smoke test on a phone viewport
```

Conventions that matter:

- Dates are `YYYY-MM-DD` strings, times `HH:mm`; an end time ≤ start time means the entry crosses midnight.
  Use helpers in `src/lib/time.ts`; do not hand-roll date math.
- `durationMin` and `amount` are derived and cached; always create/update entries through `src/db/repo.ts`
  (`addEntry`, `updateEntry`, `setBilled`, `deleteEntry`) so derived fields, sync flags and tombstones stay right.
- `billable === false` marks work never to be invoiced; `undefined` means billable. Use `isBillable()`.
- **Money columns** on every entry: `amount` is the gross in `currency`; `feeAmount`, `netAmount`, `fxRate`,
  `netAmountEur`, `settlement` ('actual' | 'estimated') and `payoutId` let reports sum in EUR. Direct work gets
  `settleDirect()` (fee 0, net = gross, EUR at rate 1); platform entries (`source: 'upwork'`) carry what the import
  or the allocation set. `timeless: true` entries only report a duration: show it instead of the times.
- Upwork data: `upworkTransactions` is the raw ledger (never edited by derivations; `eurAmount` on withdrawals is
  the one user-entered field); entries are one per contract, day and memo, keyed by `externalId` = `upwork:<contractId>:<date>:<memoId>`
  (memo id = tail of the MCP row cursor); hours with zero charges import as non-billable; fixed-price milestones
  and bonuses have no hours on Upwork, so the user estimates them on the Upwork milestones screen
  (`src/lib/upwork/milestones.ts`): one entry per row keyed `upwork:milestone:<txId>`, `estimatedHours: true`,
  gross as invoiced, hours suggested as amount ÷ the client's rate (else 60 USD/h, `suggestedMilestoneHours()`),
  rate = gross ÷ hours, settled from its own invoice row; projects carry
  `upwork.contractId`, clients `upworkClientId`. Fee rows reference the *term* id, time rows map term → contract.
  Settlement (`src/lib/upwork/allocate.ts`) is derived from the ledger and cached on the entries: fees link to
  invoices by contract and day, payouts pay the oldest earnings first (FIFO), an entry's `fxRate` is that of the
  payout that covered its invoice (EUR amount typed in on the Payouts screen or matched from a bank statement by
  `src/lib/upwork/bankCredits.ts`: booked 1–14 days after the withdrawal, rate 0.78–1.02), otherwise the ECB rate of the day
  (`src/lib/fx.ts`, cached in `settings.upwork.fxRates`) and `settlement: 'estimated'`. Run
  `recalculateWithRates()` after imports and payout edits; never edit the cached columns by hand. Screens call
  `pullLatest()` (`src/sync/pullLatest.ts`) first, so a device never derives from a stale copy and pushes it over
  fresher cloud rows. **Upwork entries are billed by the ledger, not by hand**: `isBilled`, `invoiceDate` and
  `invoiceRef` are part of the settlement patch, true once the week's hourly invoice row exists (which is also
  when the fee, and so the net, becomes actual). The import leaves new rows unbilled; the entry form and
  "Mark billed" leave Upwork rows alone. Money in Entries and Reports is **net in EUR** (`netEurOf()`, so direct
  and platform work add up); with a platform client selected (`isPlatformClient()`), Reports shows gross, net and
  net EUR side by side in that client's currency. `totals()` carries billed/open money net and in EUR,
  `feeEstimated` counts platform rows still awaiting their invoice. The customer statement has optional `net` and
  `netEur` columns, on by default for platform clients (`PLATFORM_DEFAULT_COLUMNS`, setting
  `summaryColumnsPlatform`); the master export stays gross.
- **Other income** (`otherIncome` table, cloud `other_income`): rent, investment returns, sales of goods, social
  benefits and the rest, in EUR. The source is the owner's personal finances app (repository
  `personal-finances`, `backend/other_income.py`): every bank sync mirrors its income records into the cloud table
  with their real date, the app's kind, the category name (`sourceCategory`), party and description, keyed
  `importKey = pf:<record Id>` with a deterministic row id; salary (Alga) stays out, it is the billed work. The
  owner's own columns are `type` (their category), `amountOverride` (amount to count) and `excluded`: the finance app
  never sends them in its sync (its `--apply-review` sets them once from the review workbook), so edits made here on
  finance-app rows (`adjustOtherIncome()`; date, booked amount, party and notes stay the finance app's) survive it.
  `typeResolver()` gives every row a type: its own, else the one most used for rows of the same finance-app category
  and kind (excluded rows not counting), else the finance-app category name. `countResolver()` learns the counted
  amount the same way: a finance-app row without an owner amount counts 0 when the owner counts every row they typed with
  that type 0 (at least two adjusted, all to 0), else its booked amount. Totals use that counted amount; rows that
  count nothing (`countsNothing()`: adjusted to 0 or excluded) are left out of totals and hidden on the screen unless
  `settings.incomeShowZero`. The owner leaves a row out by counting it 0 (there is no per-row exclude switch).
  **Review of new lines**: a finance-app row the owner has not touched (`needsReview()`: no own `type`, no
  `amountOverride`, not excluded) is listed by `<IncomeReview>` on the Data screen and on Other income, with the
  suggested type and counted amount to approve or change (`approveOtherIncome()`, `approveAllOtherIncome()`); the
  Data item of the bottom navigation shows how many wait. Saving such a row from the rows table (the adjust card) approves it too. Until approved a row counts as suggested.
  The Type field is a full dropdown of `knownTypes()` plus "New type…". Rows can also be added by hand (`defaultIncomeDate()` = the Sunday of the current week). Reports adds
  `incomeTotals()` of the period, by type, to the billed work's net EUR as "Total income".
- **Employer's report** (`src/lib/employerReport.ts`, `/reports/employer`): the monthly Darba devēja ziņojums
  (EDS document DokDDZv5) of the owner's company, one employee on a fixed gross salary. Hours =
  `min(round(tracked) + adminHours, norm)`; the norm (`normHours()`) is computed from the Latvian holiday rules and
  matches the published calendar; `payroll()` works in cents. Company, employee and salary data are personal: they
  live in `settings.employerReport` (never in code, tests or fixtures). Unlike the other settings they follow the
  owner to every signed-in device, at their request: one record per account in the cloud table `employer_settings`
  (own row only), synced by `src/sync/employerSync.ts` when the screen opens and when they are saved, not by the
  sync engine. The newer copy wins as a whole (`updatedAt`); the EDS documents are joined month by month, the
  later note winning, and a deleted document stays as a `removed` note (`documentOf()` hides it) so the deletion
  reaches the other devices. They can also be loaded from a file (`employerSettingsFromFile()` reads the file
  "Save to file" writes, a backup of the app, and the `employer_report.json` of the finance app's earlier version
  of this report). The
  document goes out as an XML file (`buildDdzXml()`, the structure EDS exports) or through the `eds` Edge Function
  (`src/lib/eds.ts`; `buildDdzModel()` uses the API's field names), which holds the EDS API key as a secret. Sending
  creates and checks; submitting is a separate, confirmed step. The document number per month is remembered in the
  settings so it is never created twice. The function's request validation (`supabase/functions/eds/validate.ts`)
  is plain TypeScript shared with the app, like send-mail's.
- Hourly rates belong to the client and change over time: `client.defaultRate` applies before the first entry of
  `client.rates` (`{ from, rate }`, sorted); `rateFor(client, date)` resolves a date, `effectiveRate(client, date)`
  is what new entries suggest; a project may carry a `defaultRate` of its own, and `suggestedRate(client, project, date)`
  (timer and entry form) prefers it. Saved entries keep the rate they were saved with.
- Clients screen groups **Current** (direct, not archived), **Upwork** (`isPlatformClient()`) and **Archive**; the timer's
  picker offers current clients only (`directOnly`), and the Entries/Reports client filters list only clients with
  entries in the shown period.
- Clients hold the invoice data (`businessName`, `registrationNumber`, `vatNumber`, `vatApplicable`, `address`);
  invoices will read it from there.
- **Billing normalisation** (`src/lib/rounding.ts`): records keep real `startTime`/`endTime`/`durationMin`. New
  records also get `billedStartTime`/`billedEndTime`/`billedMin`: start snapped to the nearest 10 minutes, minutes
  in 15-minute steps counting a step once 5 minutes into it (7–19 → 15, 20–34 → 30, …); under 7 minutes stays as
  is and is marked non-billable. `amount`, open balances, statements and the master file use `billedMinutes(e)`
  (= `billedMin ?? durationMin`), so records from before the rules are billed at their real minutes and are never
  rewritten. `settings.roundingMode = 'exact'` stops deriving the columns for new records.
- The sync controller is `useSyncController()`, mounted once by `<SyncProvider>` in `App.tsx`; screens read it
  with `useSync()`. Never mount the controller twice. **The sync is manual**: it runs when the owner presses "Sync
  now" (and once on signing in). It runs by itself (app start, after local changes, every 5 minutes, on return to
  the app, retry after a failure) only on a device where the owner switched on "Sync automatically"
  (`settings.autoSync`, device-local like all settings). One exception the owner asked for: a timer entry is
  synced as it is saved ("Stop & save", and saving its form afterwards), through `sync.syncSoon()`, which runs in
  the background and never fails the caller. The Upwork screens still call `pullLatest()` before
  deriving, as part of the action the owner started.
- The sync must never hold the database for long: a read-write transaction makes every other read and write of its
  tables wait (on a phone a full pull in one transaction froze the timer and the entry form for minutes). The
  engine applies pulled rows `APPLY_BATCH` at a time, each batch in `remoteTransaction(fn, [table, 'tombstones'])`,
  saves the cursor as it goes (`safeCursor()`: only up to a `synced_at` whose rows are all in, since a bulk write
  shares one) and yields between batches. Keep new sync work in that shape. `updateSettings()` reads and writes in
  one transaction, and `stopTimer()` takes the timer in one step, so concurrent taps and sync cannot lose or
  double anything. A batch the browser interrupted (`wasInterrupted()`: "Transaction timed out due to inactivity"
  after the phone was locked mid-sync) is applied again before the sync reports an error.
- The sync must also never wait for ever: on a phone a request or a transaction can be left hanging for good when
  the app is put away or the network changes, and one hung sync blocks every later one (`syncNow()` shares the run
  in flight). Cloud requests go through `fetchWithTimeout()` (60 s), a batch through `withTimeout()`, reading the
  sign-in likewise; `syncNow()` clears the run in flight on every way out; the controller retries a failed sync
  twice by itself. A pull is taken page by page (`Remote.pullPage`), each page applied and its cursor saved before
  the next is fetched, and the sync card shows the rows received so far.
- Every synced record has `uid` (UUID shared with the cloud) and `dirty`; local numeric `id`s never leave the
  device. Dexie hooks set these; writes made by the sync engine go through `db.remoteTransaction()` to bypass them.
- Deleting a synced record must go through `db.deleteSynced()` so a tombstone is recorded. Restore and "delete all"
  tombstone every existing row first, so a restore replaces the cloud copy instead of duplicating it. `Data →
  Remove duplicates` (`removeDuplicates()`) repairs data that was duplicated anyway.
- Excel import is header-driven (English and Latvian aliases in `importWorkbook.ts`) and idempotent via
  `importKey`. New sheet layouts get an alias and a fixture sheet plus a test, not a special case in the UI.
- Heavy libraries (ExcelJS, pdfmake + fonts, Supabase client) are imported dynamically; keep the main bundle small.
- E-mail goes through `src/lib/mail.ts` → Edge Function `send-mail` (Deno, denomailer). Its request validation
  (`supabase/functions/send-mail/validate.ts`) is plain TypeScript imported by both the function and the app, so
  keep it free of Deno and Node APIs. Mailbox credentials are function secrets only.
- Customer-facing documents (`src/lib/statement.ts` → `excel/exportStatement.ts`, `pdf/statementPdf.ts`) are built
  from a pure `Statement` object so Excel and PDF always agree; `rangeLabel`/`formatDate` in `src/lib/period.ts`
  keep dates locale-independent (`DD.MM.YYYY`). Add new document types the same way (data first, renderers after).

## Changing the data model

1. Add the field to `src/db/types.ts`, the repo functions, the Excel export/import and the backup if relevant.
2. If it must sync: add the column to `supabase/schema.sql` (idempotent `alter table … add column if not exists`),
   map it in `src/sync/engine.ts` both directions, and extend `tests/unit/sync.test.ts`.
3. Note in the PR description that the SQL has to be run in the Supabase SQL editor **before** the merge deploys.
4. Local Dexie index changes need a new `this.version(n)` in `src/db/schema.ts`; never edit a released version.

## Deployment facts

- CI (`.github/workflows/ci.yml`): lint, unit tests, build, Playwright e2e, then Pages deploy on `main`.
- The app lives at `https://rolands1982.github.io/time_tracking/` (base path `/time_tracking/`).
- Pages must be enabled with source "GitHub Actions" (done). The `configure-pages` step is non-fatal.
- A device runs the offline copy it has and switches to a new deploy only on a later start, so it can be a version
  behind without showing it. Every build carries its time and commit (`vite.config.ts` → `__BUILD_TIME__`,
  `__BUILD_COMMIT__`, `src/lib/version.ts`) and publishes `version.json`, which is never cached offline; the Data
  screen shows the running version and, when a newer one is deployed, "Update now" (`updateApp()`). When the owner
  reports that a change does not show, ask for the version line first.
- The Supabase project URL and publishable key come from `.env`; the schema is applied manually from
  `supabase/schema.sql`. Edge Functions are deployed manually too (dashboard editor or CLI); note it in the PR.
- A daily scheduled Claude task pulls Upwork through the connector and runs `scripts/upwork-ingest.ts` with the
  owner's Supabase login from environment secrets (`docs/automation/upwork-daily.md`). Never print or commit them.
  Bank credits for pricing payouts arrive in the cloud table `bank_credits` from the personal finances app; the
  script reads them, devices never sync that table.
