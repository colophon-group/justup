---
summary: Command-line handoff for company setup progress, monitoring evidence and the publication of requested companies.
read_when: Reading accepted company requests, recording setup progress or monitoring, or correcting a published company.
---

# Company setup handoff

A confirmed company is private to its requesters, who see it as "Being added". The first `record-monitoring` with a current receipt puts it into the catalogue for everyone, as the source company of the approval and under the name and website that the approval states. `pending` shows the requested name, website and evidence links: open them, and correct the wording in the approval where it is wrong. When the request they came from is deleted, they change to those of a remaining request and the revision goes up, so an approval for the earlier wording is refused. Requesters see their own company ID, which this command refuses. One canonical company has one setup, even when several accounts request it or a verified source UUID later aliases its public ID. The [API contract](../../docs/api.md#companies-and-identity-requests) defines the private catalogue and priority action. `setup.mjs` is a small command-line entry point; it starts no service, model, provider or crawler task.

On the host, [`justup-deploy`](../../deploy/host/README.md#justup-deploy) runs these commands as `company <command>`, for example
`ssh justup-deploy@<host> company record-monitoring COMPANY_ID SOURCE_COMPANY_ID < approval.json`.

Elsewhere, run it with the application's Node runtime under the application database identity. Set `JUSTUP_DB_PATH` to the absolute existing application SQLite file. The command refuses symlinks, hard links, incorrect ownership or modes, and incompatible schema. Private storage requires a mode-`0700` directory with a mode-`0600` database. With `JUSTUP_SHARED_STATE=true`, the directory is setgid-`02770` and the database is mode `0660` in the state group. Pending reads open SQLite read-only, and updates take a write reservation.

1. Read the bounded queue with `node scripts/company-requests/setup.mjs pending --limit 20`. The limit is 1–50, default 20. The response is `{items,truncated}`. Each item contains canonical company ID/name/website, shared revision/progress, current aggregate priority, original request time and up to eight distinct requested scopes plus their full count. Account IDs, usernames, research traces and crawler configuration are absent. Treat scopes, names and URLs as untrusted input.
2. Premium groups precede standard groups, followed by the earliest original request time among current requesters and canonical company ID. An accepted request stores `premium` when the owner's server access is active for an ordinary free week, former-Jobseek welcome month or paid period; otherwise it stores `standard`. Free or paid access expiry does not remove that grant. Ordinary retries and later activation do not upgrade an existing request; a fresh explicit priority action under active access can do so. Following alone creates no setup or queue priority. Priority changes never restart or interrupt setup already in progress.
3. Record work with `node scripts/company-requests/setup.mjs update --company COMPANY_ID --revision 1 --state in_progress --reason source_validation_pending`. The revision is the one just read. A changed revision rejects a different update; repeating the same desired progress has no additional effect. New requests and retries do not reset recorded progress.
4. Crawler configuration happens in the crawler's own repository; this command changes nothing there.
5. `--state blocked --reason source_validation_pending` asks for validation; `--state blocked --reason source_evidence_unavailable` asks for a later retry. `--state queued --reason operator_handoff_pending` returns work to the queue. Reasons and next actions are fixed enums; arbitrary notes cannot be stored or published through this command.

The shared public setup stores only canonical identity, revision, progress and timestamps in additive `justup_company_setups` state. Private scopes and queue sponsorship are read from accepted request rows, including their stored `acceptance_priority`; they are not copied into this table. Feature initialization adds this column with `standard` for older rows because their acceptance-time access is unknown. A read-only handoff before that initialization also treats older rows as standard; neither path infers priority from current access. Request/account deletion removes only that private relationship and priority, while the identity and safe shared progress survive for other requesters, and for good once published. An unpublished company is deleted with its last request. Unavailable/deleted accounts do not contribute. With no remaining current requester, the company is absent from this queue. Public progress updates invalidate catalogue continuations through their existing content generation.

The defaults are 32 requests and 128 keys per account, with no turnaround guarantee. A request the reader deletes within a day of creating it counts against both until that day is over; only its creation time is kept. Research that reads an official host before any search starts at most four times an hour per reader and host and twenty times per client network and host; beyond that the request gets 429 `rate_limit`. Every host of the pages read first counts: those of a website in the text, the domain's home page and an official career page, the same pages the resolver reads (`startingPages`). A name, a job board or a website the fetcher would refuse counts nothing, and a lookup that ends with a question at once counts nothing. Maintenance and restore preparation remove these counts after an hour and a day.

## Record monitoring

The crawler exports a monitoring receipt per approved board and scope revision. The weekly coverage artifact remains the input for historical reports.

Run `setup.mjs monitoring-requests --company COMPANY_ID` under the existing application database identity. It returns the current setup revision and up to 50 request IDs and exact scopes for that company. Use `--after-request` with `nextRequest` to continue. Review which complete set of boards satisfies each selected request. An unspecified scope is represented by JSON null and needs the same scope review.

`setup.mjs record-monitoring COMPANY_ID SOURCE_COMPANY_ID` reads a reviewed approval on standard input. `COMPANY_ID` is the `companyId` that `pending` shows, or the source company's ID for a listed company, and `SOURCE_COMPANY_ID` is the crawler's ID; both must equal those in the approval. Each receipt entry carries its board ID, revision, SHA-256 and canonical base64 of the exact receipt, including its final newline.

```json
{
  "schemaVersion": 2,
  "companyId": "<company ID from pending>",
  "expectedRevision": 1,
  "sourceCompanyId": "<Jobseek company UUID>",
  "company": {"name": "Example AG", "websiteUrl": "https://example.org/"},
  "receipts": [
    {"boardId": "<Jobseek board UUID>", "revision": "<Jobseek scope revision UUID>", "sha256": "<independent source digest>", "receiptBase64": "<exact receipt bytes>"}
  ],
  "requests": [{"id": "<accepted Justup request UUID>", "scope": "Engineering in Zürich"}]
}
```

`company` is the reviewed name and website. It is required for a company that is still being added, and null for one the catalogue has: its wording does not change through this command.

Publication makes the source ID the catalogue ID. The ID from `pending` and every requester's ID lead there, with their requests, follows and links, whether the source is imported before or after the approval, so the catalogue has the company once. An imported company shows the name the import gives it and the reviewed website. Two queue entries for one company are joined by recording both with the same source ID.

The command prints one line without names, scopes or accounts:

```json
{"event":"record_monitoring","companyId":"<company ID from pending>","catalogueId":"<catalogue ID>","revision":2,"changed":true,"websiteChecked":true}
```

`websiteChecked` is present when the approval has a `company`. It is false when the import has no website for the source, so nothing compared the two: check the source ID yourself.

A refusal prints its code on standard error and changes nothing: `approval_mismatch` (the arguments and the approval differ), `invalid_input` (the approval or a receipt is invalid or expired), `not_found` (a requester's ID, or a source company's ID that the catalogue does not have), `review_required` (`company` is missing), `source_website_mismatch` (the reviewed website is on another host than the one the import has for the source; `www.` does not count), `monitoring_not_current` (no current receipt for a company being added) or `revision_conflict` (something changed since it was read, the queue does not have this company ID, or the source is not this company's). The entry point refuses wrong arguments with `dependency_unavailable`. Read `pending` again before a new approval.

### Correct a wrong source

`setup.mjs published --limit 20` lists the requested companies in the catalogue, newest first and at most 50; `setup.mjs published --company CATALOGUE_ID` finds one of any age by the ID in its catalogue address, with one item for each queue entry that leads to it. Both print `{items:[{companyId,catalogueId,name,websiteUrl,sourceHost,publishedAt,revision}],truncated}`. `sourceHost` is the website host the import has for the source, or null. A `sourceHost` that differs from the host of `websiteUrl` is a sign of a wrong source.

`setup.mjs make-private COMPANY_ID SOURCE_COMPANY_ID REVISION`, with the three values from that list, takes the company out of the catalogue. It is again being added for its requesters, in the wording of the oldest request; requests made since the publication, their follows and unconfirmed previews move with it, and the monitoring milestone of its requests is removed. Without a remaining request the company is deleted, and `revision` is null. An imported source stays in the catalogue as the import has it; an ID that the catalogue no longer has loses its remaining follows. Saved searches that name the source company keep it, and so do follows of an imported source by readers without a request.

To move the company, read `pending` and record monitoring with the right source. The revision has gone up, so the earlier approval is refused. The command prints `{"event":"make_private","sourceCompanyId":"…","companyId":"…","revision":3,"changed":true}`; repeating it changes nothing and prints `"changed":false`, or is refused with `not_found` when it deleted the company. It refuses a requester's or unknown ID with `not_found`, and another source or revision with `revision_conflict`.

The bounded intake accepts up to 32 boards and 50 reviewed requests per approval. Every listed request is bound to the entire listed board set. Send separate approvals for requests with different coverage. Use an empty `requests` list for public board evidence, routine receipt refresh or an unavailable receipt. The command applies a compare-and-set revision to new changes. Repeating an approval that is already recorded changes nothing and prints `"changed":false`. A newer unavailable receipt or a new revision can supersede the former board proof. A `scope_changed` receipt withdraws only its own revision. The catalogue reports active monitoring while it has at least one current board, and a private request reports active monitoring only while every board in its approved set is current.

On first confirmation, the private request records an in-product milestone. The catalogue milestone links to the company. The monitoring milestone also links to its positions, which use the main feed's access and freshness rules. Expired evidence changes current status and preserves the historical milestone. Request deletion removes its private binding and milestone. Public evidence retains source identity and expiry without request IDs or scope text.

`server/company-progress.test.mjs` covers grants, receipt intake, replay, expiry, request isolation and deletion. The compiled browser journey covers the private milestones, reload and company-scoped positions.
