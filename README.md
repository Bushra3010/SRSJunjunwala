# SRS Overseas Factory ERP

Next.js 15 (App Router) + Supabase (Postgres, Auth, RLS). Built from `../PRD_SRS_Overseas_Factory_ERP.md`.

## What's built (PRD Phase 2 core + parts of Phase 3)

| Module | Status | Notes |
|---|---|---|
| Auth & roles | ✅ | Email/password, 9 roles, role-filtered menu, **RLS enforced in the database** |
| Weighbridge | ✅ | Ticket capture (manual), permanent IDs, RST cycles, duplicate/ambiguous detection, exceptions queue, second weighing |
| Quality Control | ✅ | Inbound (multi-variety, moisture, sacks) and outbound (multi-variety loading), draft → submit → post, return, reverse-and-correct |
| Purchase / Sales orders | ✅ | Create, balances from posted QC, pending vs posted receipts/dispatches, close/cancel with reason |
| Inventory | ✅ | Append-only stock ledger, balances by variety/location/lot, estimated milling output kept separate |
| Overview | ✅ | KPIs, vehicle queue, needs-attention list |
| Admin dashboard | ✅ | Live figures from `admin_dashboard()` (admin/management only) |
| Real-time | ✅ | Pages refresh automatically via Supabase Realtime when tickets, QC, orders or stock change |
| Admin | ✅ | Users & roles, masters, calculation settings, audit trail |
| Accounts | ✅ | Party ledgers, payments & receipts, TallyPrime export |
| Purchase QC + purchase slip | ✅ | Phone screen `/purchase-qc` (RST/sauda search, moisture, bags received/returned, claim, godown). Posting the QC builds the slip automatically; Khad filled in later; admin/accountant edit, finalise, pay; print; WhatsApp to broker (manual link, or automatic via the WhatsApp Business API). Parameters in `/purchase-slips/settings` |
| Stores & Repairs, Reports, Notifications, SMS ingest | ⏳ | Phase 3–4 placeholders |

### Integrity rules (PRD §2.2, §9)
- RST is never a key. Every record has a permanent `PID-xxxxxx`; tickets belong to an **RST cycle**.
- Same RST + cycle + vehicle → `duplicate`. Same RST + cycle, different vehicle → `exception` (a person decides).
- Posting is one database transaction (`post_qc_inbound` / `post_qc_outbound`): QC, order balance and stock move together.
- Posted records can't be edited. Corrections = **reverse** (reason required, reversing stock rows) + a new draft linked by `amends_id`.
- Stock movements are append-only. Every change lands in `audit_log` with user, old/new values and reason.
- Over-allocation against a sales order is blocked unless a QC head/admin gives an approval reason.

### Placeholder calculations — confirm with the client (PRD D-03, D-04)
- **Inbound:** line net = ticket net × line sacks ÷ total sacks; rejected = net × (rejected + returned) ÷ sacks; moisture deduction = (net − rejected) × max(0, moisture − base%) ÷ 100. Base% is in Admin → Calculation settings.
- **Outbound:** quantity = bags × bag weight.

## Run locally

```bash
cp .env.example .env.local   # fill in Supabase URL + keys (or `vercel env pull .env.local`)
npm run dev
```

Without Supabase settings, the app shows a setup screen.

### Database
Migrations are in `supabase/migrations`, and starter masters are in `supabase/seed.sql`. Apply them in order to the Supabase project, either with the SQL editor or with `npx supabase db push --db-url "$POSTGRES_URL_NON_POOLING"` followed by running `seed.sql`.

Test the database logic without Supabase (in-memory Postgres via PGlite):

```bash
npm run db:verify
```

This runs the PRD §14 scenarios: RST reuse across cycles, duplicate SMS, ambiguous RST, multi-variety posting, reversal, over-allocation and role isolation.

### First admin

```bash
npm run user:create -- you@company.com admin "Your Name"
```

After that, an admin can add users from **Admin → Users & roles**. That needs `SUPABASE_SERVICE_ROLE_KEY` on the server.

## Roles

`admin`, `management`, `weighbridge_operator`, `qc_unloading`, `qc_loading`, `qc_head`, `foreman`, `store_custodian`, `commercial`. See `src/lib/roles.ts` for the menu and the RLS policies in the migrations for data access.

## Starting from an empty database

`supabase/seed.sql` only creates the plant and calculation settings. Before capturing the first ticket, an admin should:

1. **Weighbridge → RST cycles**: start the current RST cycle.
2. **Admin → Masters**: add varieties, suppliers/customers, brokers and locations.
3. **Admin → Users & roles**: add staff accounts.

## Purchase slip — WhatsApp Business API (automatic sending)

Manual sending (opens WhatsApp with the slip text and link) works without setup. For automatic sending after payment:

1. In Meta Business Manager, set up WhatsApp Business (Cloud API) for the factory number.
2. Create and get approved a template named `purchase_slip` (language `en`) whose body has 5 values:
   `{{1}}` slip no, `{{2}}` party, `{{3}}` RST · vehicle · date, `{{4}}` total payable, `{{5}}` link to the slip.
3. Set on Vercel: `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` (optional: `WHATSAPP_SLIP_TEMPLATE`, `WHATSAPP_TEMPLATE_LANG`,
   `NEXT_PUBLIC_SITE_URL` for the link).
4. Tick "Send automatically after payment" in Purchase slips → Slip parameters.

## Sauda approval, tanks per variety and packing (25 Dec 2026)

Needs `supabase/apply_2026-12-25.sql` (run once in the SQL Editor); until then the new pages say so and the rest works as before.

- **Sauda approval:** a PO / SO picked on New weighing goes straight on. One assigned later (Assign sauda) waits for the accountant in
  Accounts → Sauda approval before QC. Setting `sauda_needs_approval` (0 = off).
- **Running weight:** the side menu keeps the scale's port open on every screen (`src/lib/scale-connection.ts`), so the old weighbridge
  software can use the port only after Disconnect.
- **Varieties apart:** length and rice % per variety on Production → Recovery standards. Rice tanks, packing and
  recovery per variety on Production → Rice tanks & packing. Setting `keep_varieties_apart` (0 = varieties may share a dryer).

## Changes of 26 Dec 2026

Needs `supabase/apply_2026-12-26.sql` (after the 25 Dec file), run before the new version is deployed.

- **Rice length:** soaking tanks have no variety of their own. The foreman sets the grader's length on `/mill`; outputs, stock, standards and
  recovery follow it. A rice tank takes one length at a time and changes by itself once it is empty.
- **Opening stock:** Inventory → Opening stock (admin, management). Paddy goes to soaking like unloaded paddy, rice can be sold or packed.
- **QC before the sauda:** a weighed truck is in QC at once; the entry posts after the sauda is approved. Setting `qc_waits_for_sauda` (1 = the old way).
  The accountant changes a wrong sauda at approval; there is no "send back".
- **Weighing screen:** F3 opens a truck for its second weight with its data filled in; broker first, then his POs. It is the home page of the
  weighbridge login; the operations dashboard is `/dashboard`. What the slip prints: Weighbridge → Slip format.
- **Varieties:** paddy / rice and the type of rice, in Admin → Masters; orders ask for them in that order.

## Changes of 27 Dec 2026

Needs `supabase/apply_2026-12-27.sql` (after the 26 Dec file), run before the new version is deployed.

- **Party of the truck:** the PO list shows the party. After picking the PO the operator can enter a party when the PO has none, or another one than the PO's.
- **Approval:** a PO / SO picked on the weighing screen also waits in Accounts → Sauda approval, where several are approved together. QC does not wait.

## Notifications & Tasks (30 Dec 2026)

Needs `supabase/apply_2026-12-30.sql` (after the 27 Dec file); until then the bell is not shown.

- The bell at the top of every screen, and `/tasks`, show each person only what is theirs: tasks given to them by name, and work waiting for
  their role (`my_inbox()`, worked out from the live records). Administrators and management also see what waits with the team.
- Administrators, management, the QC head and the production manager give tasks. Whoever gave one is told when it is done.
- The same file: an open PO can be edited (Purchase Orders → Edit PO), and a truck cut on the wrong PO moved from the sauda sheet (Change PO).

## Weighbridge machine push API

The weighbridge software can push weighings straight to the ERP (`/api/weighbridge/v1/tickets`, `.../tickets/{id}`,
`.../live`). One API key per machine, created by the admin under Weighbridge → Machines (API); only its hash is stored.
Contract for the vendor: [docs/WEIGHBRIDGE_PUSH_API.md](docs/WEIGHBRIDGE_PUSH_API.md). Needs `SUPABASE_SERVICE_ROLE_KEY` on the server.

## Hosting: Cloudflare Workers (since 9 Dec 2026)

The app runs on Cloudflare Workers through OpenNext (`@opennextjs/cloudflare`), in the Cloudflare account
srs.overseas.up@gmail.com: **https://srs-factory-erp.srs-factory-erp.workers.dev**. Vercel's settings are left in place.

- Build and deploy: `npm run cf:deploy` (or `cf:build`, then `npx opennextjs-cloudflare deploy`). Wrangler needs **Node 22+**.
- Local check of the Cloudflare build: `npm run cf:preview` (http://localhost:8787).
- Server secrets live on Cloudflare (`npx wrangler secret put NAME` / `secret bulk file.json`):
  `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (+ optional WhatsApp / weighbridge ones).
  `NEXT_PUBLIC_*` values are also read from `.env.local` at build time.
- Worker size is about 2.5 MB compressed; the free plan allows 3 MB, the $5/month plan 10 MB.

## Android app

`android/` is the phone app (`com.srsoverseas.erp`): it shows the live site, and adds printing, saving files to Downloads, the microphone for voice notes, opening WhatsApp, and a message when there is no internet. Changes to the website show in the app without a new APK.

- Build: `cd android && ANDROID_HOME=~/Library/Android/sdk ANDROID_SDK_ROOT=~/Library/Android/sdk ./gradlew assembleRelease` → `app/build/outputs/apk/release/app-release.apk`. Raise `versionCode` in `app/build.gradle` for every new release.
- The signing key is outside the repository, in `../SRS-app-key/` (key file and `keystore.properties`). Keep a backup: updates to an installed app must be signed with the same key.
