# Private office

Open `/admin/` on the HTTPS portfolio origin. The public Astro build contains the contact form. The office runs separately and stores its database, uploads and release snapshots outside the checkout. The server exposes only its sign-in shell and static UI files to anonymous visitors. Reading or changing records requires a session. Only the contact form accepts anonymous submissions.

## Use the office

- In **Inquiries**, filter by status or search messages. Save a reply note, start a proposal, or choose **Save as client** to review the sender’s details before saving. Reply by email. Archiving keeps the message. The office has no automatic deletion job.
- In **Clients & terms**, search and edit clients, set separate billing and signer contacts, and save a project, purchase order, agreement date, payment terms and a fixed fee or hourly rate. Notes stay private. Choosing a client copies their details into a document. Check those details before sending.
- In **Documents**, choose a template, fill in the fields and save a draft. Leave the invoice or statement of work number blank for automatic numbering by issue year. Matching manual numbers advance the sequence. The agreement date adds a reference only. Enable late fees separately when agreed. A custom due date overrides the number of days. Save changes before downloading a PDF. Preview shows content, while the PDF includes print pagination and footers. Send the PDF yourself. Marking it sent locks its contents and terms. Duplicate it for revisions. Mark sent invoices paid after receiving payment.
- In **Projects**, edit the current selection. Saved changes remain private until Publish. Check the draft preview, choose four visible featured projects with taglines and put the other projects in display order. The first four remaining entries also appear on the home page. Removing a project removes its entry and linked study from the next release. Restore it to bring it back. Long case studies and historical entries outside the selection remain in source.

## Test

Use Node 26 from the repository root. Run `npm ci`, `npm ci --prefix admin`, `npx playwright install chromium`, then `node --test admin/*.test.mjs`. Run with mail credentials unset. Tests use temporary directories, in-memory databases, example documents and an intercepted HTTPS origin. The publish test deliberately supplies a missing image on the second build.

## Prepare a release

Use a clean, dedicated checkout of the reviewed commit. The Compose overlay replaces the static origin configuration. Keep the existing site-data mount and the same Compose project name. Do not run a second copy against the same database. The Node service has no published host port.

1. Run `npm ci`, `npm ci --prefix admin`, `npx playwright install chromium` and `npm run record:clpr` in the release checkout. Check `node scripts/check-clpr-recording.mjs --built` before building the office image. This keeps the engineering desk recording matched to the worker. Keep generated measurements out of the source commit.
2. Set `OFFICE_DIR` to a private absolute directory outside the repo. Create it and `$OFFICE_DIR/data/public-site` with mode 0700, owned by UID 1000, which runs both services. Set `OFFICE_REVISION` from `git rev-parse HEAD`.
3. Generate a unique password of at least 16 characters and a random 160-bit Base32 key in a password manager. Enroll that key in the owner's authenticator using six digits, SHA-1 and a 30-second period. With shell tracing disabled, pipe the password and uppercase unpadded key as two lines from a secret manager to `node admin/setup.mjs "$OFFICE_DIR/credentials.json"`. The command writes a new mode-0600 file containing the scrypt verifier and authenticator key. Store an encrypted recovery copy separately. To rotate, prepare a new file and recreate the office container. Restarting ends all sessions. They otherwise expire in eight hours.
4. Create `$OFFICE_DIR/mail.env` mode 0600. Set `BREVO_API_KEY` (or `RESEND_API_KEY` for Resend), `CONTACT_NOTIFICATION_TO` and `CONTACT_NOTIFICATION_FROM` using a verified sender. Use bare email addresses. Brevo takes precedence if both keys are present. An empty file disables email. New submissions trigger an owner alert and a visitor confirmation. Repeat submissions from the same address within an hour skip the visitor confirmation. Replies go to the public portfolio email. The page and email share the hourly range in `src/content/consulting.json`. The inbox stores submissions before attempting notification. Failed mail does not undo the message or retry it. Check delivery with a controlled submission.
5. Run `docker compose -f deploy/compose.yml -f deploy/office.yml config --quiet` and build the office service. Use the existing Compose project and deployment directory when applying this overlay. Preserve the edge route to the static origin, including `/admin/*` and `/contact/inquiry`. Exclude both paths from edge caching and analytics injection. The legacy `/api/*` route is independent. The inner proxy overwrites the client identifier with its direct peer. Behind a shared edge, login and form limits are shared by that peer.
6. Back up the old database first. For a private import, pipe the single JSON result of the query below from the legacy PostgreSQL database to `docker compose -f deploy/compose.yml -f deploy/office.yml exec -T office node admin/import-inquiries.mjs /data/office.sqlite /dev/stdin`. Use unaligned tuples-only output and never log the stream. Compare source and imported counts. Repeating an import skips matches on email, message and creation time. This does not change the original database or its retention policy.

```sql
SELECT coalesce(json_agg(t), '[]') FROM
  (SELECT name, email, message, created_at FROM contact_messages ORDER BY created_at) t;
```

7. Verify sign-in, sign-out, a test inquiry, preview and PDF download. Before the first Publish, Caddy serves the existing static release. After Publish, check `/PROJECT_RELEASE`, `/REVISION`, the changed project page and its images, and confirm that the contact page sends inquiries. Once a published pointer exists it takes priority over updates from the static deploy branch. For later code releases, rebuild and recreate the office from the new reviewed checkout, then republish the saved catalog. The initial seed runs once.

## Recovery

Back up SQLite using its online backup API or stop the office and copy the whole data directory including WAL files. Include uploads and release snapshots. Restrict and encrypt backups. To roll back public content, atomically replace the relative `data/public-site/current` symlink with the previous release directory name. To return to the static updater, move that symlink aside and check the selected revision. Keep the office proxy running for submissions. Neither operation rolls back private records. Retain previous builds for rollback and monitor free disk space. The office does not prune releases.
