# Business documents

Branded PDFs for client work: a proposal, a services agreement, a statement of work, an invoice and a mutual NDA. Each document is a JSON file. `npm run doc` prints it with the site's fonts, the PF mark and the three ink colours, through the same headless Chromium that prints the résumé.

```bash
npm run doc -- business/examples/invoice.json   # writes business/examples/invoice.pdf
npm run doc -- business/examples/*.json         # all six samples
```

To make a new document, copy the matching file from `examples/`, change it and print it. A missing required field stops the print and names the field, so a half-filled document never comes out.

## Keep real documents out of this repository

This repository is public. Keep client files somewhere else, such as `~/Documents/Business/<client>/`, and pass their paths:

```bash
npm run doc -- ~/Documents/Business/example-outfitters/invoice-2027-004.json
```

The PDF is written beside its JSON file. In case one ends up here anyway, git ignores `business/clients/`, `business/private.json` and every PDF under `business/`.

## Which document, when

1. **NDA** (`nda`), if the client wants one before sharing details.
2. **Proposal** (`proposal`): the problem, the plan, and a fixed or hourly price.
3. **Services agreement** (`agreement`): signed once per client. It holds the standing terms: payment, ownership, confidentiality, AI tools, liability and ending the work.
4. **Statement of work** (`sow`): one per project, signed under the agreement. Either a fixed price paid in instalments, or an hourly rate with an estimate and a weekly limit.
5. **Invoice** (`invoice`): hourly work every two weeks, fixed-price work on the SOW's schedule. Once payments cover the total it prints "Paid in full" and drops the payment instructions, so the same file serves as a receipt.

## Fields

Every document has `type` and a `client` with `name` and `email`. Agreements and NDAs also need `client.entity`, such as `"an Illinois limited liability company"`. Optional client fields: `address` (a list of lines), `attention`, and `signer` (`name`, `title`, `email`), which fills in the signature block; without a signer the block has a blank line for name and title.

| Type | Required | Optional |
|---|---|---|
| `invoice` | `number`, `issued`, `items` | `due` (otherwise `issued` plus the payment terms), `period` (`from`, `to`), `reference`, `purchaseOrder`, `agreement` (the agreement's date; adds the late-interest sentence), `payments` (`date`, `amount`, `method`), `paymentInstructions`, `notes` |
| `proposal` | `date`, `project`, `summary`, `options` | `number`, `validUntil` (otherwise 30 days after `date`), `approach` (`title`, `detail`), `deliverables`, `timeline` (`when`, `what`), `excluded`, `nextSteps` |
| `agreement` | `effective` | `portfolio`: `true` lets you name the client in a portfolio or résumé; `false` forbids it without the client's written permission |
| `sow` | `number`, `date`, `agreement` (the agreement's date), `project`, `deliverables` (`name`, `detail`, `acceptance`), `fees` | `background`, `excluded`, `assumptions`, `start`, `milestones` (`name`, `date`), `contacts.client`, `otherTerms` |
| `nda` | `effective`, `purpose` | |

- An invoice item is either hours (`quantity` and `rate`, with `unit` defaulting to `hr`) or a flat `amount`. Totals are worked out in whole cents.
- A proposal option has either a fixed `price`, or a `rate` with `hours` as `[low, high]`; the price column then shows the cost range.
- SOW `fees` is `{ "kind": "fixed", "price": 9600, "schedule": [...] }`, where every instalment has a `percent` (adding up to 100) or every one an `amount` (adding up to the price), or `{ "kind": "hourly", "rate": 125, "estimate": [100, 120], "limit": "10 hours in any week" }`.
- An NDA's `purpose` finishes the sentence "The parties want to share information in order to …".
- Dates are `YYYY-MM-DD`; amounts are dollars as numbers (`812.5`, not `"$812.50"`).

## Standing terms

`defaults.json` sets the terms every document uses: invoices due in 15 days, 1.5% a month interest on late payments, $125 an hour for approved extra work, hourly billing every two weeks, 5 business days for reviews and acceptance, 30 days of free corrections, 14 days' notice to end the work, confidentiality for 3 years, Illinois law and Cook County courts. Change a term:

- for every document, in `defaults.json`;
- for your own copy only, in `business/private.json`, which git ignores. Put your bank details here as `{ "terms": { "paymentInstructions": ["…"] } }`, never in `defaults.json`;
- for one document, in its `terms`, such as `"terms": { "paymentTermsDays": 30 }`.

Your name, email, phone, website and city come from `src/content/resume.json`, so a change there reaches every document. A document's `from` overrides them, and `private.json` can hold a `sender` block, for example if you trade under a company name later.

## Before you send a contract

These templates are a starting point, not legal advice. Have a lawyer licensed in Illinois read the agreement, the statement of work and the NDA once before you use them, particularly ownership (section 6), the warranty disclaimer and limitation of liability (sections 10 and 11), and the late-interest rate.

## Code

- `lib.mjs`: escaping, money in cents, dates, invoice and instalment arithmetic, and the page every document prints on: masthead, ink bands, fonts and signature block.
- `templates/`: one module per document type. `clauses.mjs` holds the confidentiality and general clauses the agreement and the NDA share.
- `documents.mjs`: the list of document types, and the sender, terms and brand artwork they print with.
- `render.mjs`: the command behind `npm run doc`.
- `documents.test.ts`: runs with `npm run test:unit`. It checks the arithmetic, that every sample renders with no missing values, that a paid invoice prints as a receipt, and that every "section N" in the agreement points at that section.
