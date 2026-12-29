---
summary: The scheduled Cloudflare Worker that watches the site from outside and mails the operator.
read_when: Deploying, proving or removing the outside check, or changing what it calls a problem.
---

# Outside check

The Worker `justup-outside-check` asks for the public page and `/api/v1/health` every five minutes. It mails the operator
when a problem starts, once a day while it lasts, when it is over, when the build ID at `/api/v1/version` changes, and when
its mails go to another address. It uses nothing on the host, so it also speaks when the host cannot.

| Problem | When |
| --- | --- |
| The site does not answer | The page is not 200 with HTML, or the health address gives no JSON with 200 or 503 |
| The service is not ready | `ready` or the `ok` of a part in `CHECKS` of [`health.mjs`](../frontend/health.mjs) is not true, or the JSON is not from the API. A part with `works`, such as `storage` or `sweep`, does not count: the host mails it |
| No new listings | No import was accepted, or the last one ended more than 6 hours ago or more than 5 minutes in the future |
| Listings are paused | `coverage.stale` is true |
| The host gives no sign | The [operator mail](../host/README.md#operator-mail) did not name itself in the health answer for more than an hour, while the site answered. It does not run, or its mails are refused |
| A check inside the service reports a problem | A part that `CHECKS` does not name has `ok: false`, because the API is newer than this check |

The first two and the last one count after four failed tries a minute apart, so a deployment is no problem. A dead host is told 3 to 9
minutes after it dies.

- `look.mjs` holds the rules, `worker.mjs` the schedule handler and the Durable Object that keeps what was told, and
  `outside-check.mjs` the commands. [`health.mjs`](../frontend/health.mjs) reads the health answer.
- Mails go out through Cloudflare Email Sending, from `outside-check@alerts.<zone>`, using the `zone` of
  [`site.json`](../frontend/site.json). They use neither the provider nor the sender domain of account mail.
- The mail about a build names the old and the new ID. Each deployment and rollback of the host is told; without either,
  someone else may have changed what runs. It repeats what the site says of itself, so it does not prove what runs there.
  A site that is down or names no build has not changed. On a day that had a mail, it waits for the next mail about a
  problem or for the next day, so that builds do not use up the mails. It then names the last ID told, the newest one and
  how many came between.
- The first mail of a UTC day repeats every problem that is still open, with the time it was first seen, so nothing else can use
  up that mail. Each mail says what readers notice and what to do, and its subject names the most serious problem.
- Before the first accepted import nothing is listed yet, so "Listings paused" comes once a day until there is one.
- It sends at most 10 mails a UTC day; the tenth says so, and the next day begins with the state. After the tenth only a new outage
  of the site is told, once an hour at most.
- When its memory fails, it cannot know what it told. It then mails only in the looks at 00:00, 03:00 and so on (UTC), so a problem
  that starts meanwhile is told up to three hours late. One mail covers every problem. A site that is well gets none, unless
  the memory can be read but does not take the end of a problem or a new build. Such mails do not count toward the 10.
- A mail that Cloudflare refuses with a code did not go out and is tried again at every look. One without an answer may have
  arrived each time, so after three of these it is tried every three hours only. After three tries the next thing to tell
  replaces a mail, with everything that is wrong then and the name of the mail that was refused or may not have arrived. Each
  try is written to the memory first, so a run that is cut off can repeat a mail once, but not at every look.
- The memory holds a hash of the operator's address. After it changes, one mail goes to the new address, not to the old one.
- A run whose mail or memory failed is an error in the Worker's cron events and its log in the Cloudflare dashboard, with the
  [code](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/#error-codes) Cloudflare gave:
  `E_SENDER_DOMAIN_NOT_AVAILABLE` for a sender domain that is not set up, `E_RECIPIENT_NOT_ALLOWED` or
  `E_RECIPIENT_PLAN_RESTRICTED` for an address that is not verified. A mail that was accepted but did not arrive is in the
  activity log of Email Sending.
- It cannot tell that Cloudflare is down, or that search, sign-in or payment fails. When its schedule stops, its mails are refused
  or the account's daily Workers limit is used up, the operator mail of the host tells it after an hour. It names itself in
  the health request for that, but not while a mail of its own waits.

A mail that its provider accepted but never delivered counts as sent, here and in the operator mail of the host, so neither
tells it of the other. On the first day of each month, look in the activity log of Email Sending and in the mail log of Resend
that the last operator mail of each was delivered, and that both are in the mailbox and not in spam.

Run `npm run test:node -- deploy/outside-check/*.test.mjs`. The tests use no network.

## Deploy

Once, in the Cloudflare dashboard under Compute, Email Service, using the `zone` of [`site.json`](../frontend/site.json):

1. Email Routing, Destination Addresses: add the operator's address and open the link in the mail Cloudflare sends to it. On the
   free plan Cloudflare delivers only to verified addresses, without a charge. Do not press "Onboard Domain" on this page:
   it would add MX and SPF records to `<zone>` itself.
2. Email Sending, Onboard Domain: choose `alerts.<zone>`. The records it lists must all be for `alerts.<zone>`,
   also the DMARC record. One for `_dmarc.<zone>` would set the rule for the domain account mail comes from: stop there.

Check that the account has a free cron schedule: the free plan has five. Then, from a clean
checkout of the released commit, which has to be on `main` as last fetched:

```sh
node deploy/outside-check/outside-check.mjs deploy
```

It reads these from the environment and uploads code, schedule, memory and address together:

- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, as for the [site](../frontend/README.md#site). The token needs
  Workers Scripts edit on the account.
- `JUSTUP_ALERT_EMAIL`, the operator's verified address. It is a secret of this Worker. Deploy again after it changes.

Deploy the check again with every release that changes `deploy/frontend/health.mjs`, after the API of that release runs:
the check requires `watchers` and every part that its `CHECKS` names. When the API is rolled back behind a release that added a part,
deploy the check again from the commit the API then runs; until then it says that the service is not ready.

## Prove

1. Deploy it while the site does not answer, such as before the site's first deployment. "Justup, seen from outside: New: No
   answer from the site" arrives within 25 minutes; Cloudflare can need 15 of them to start a new schedule.
2. Deploy the site. "Justup, seen from outside: Over: No answer from the site" arrives within 10 minutes once an import was accepted. If
   it names only the first problem, the next mail tells the rest.
3. Without the second mail, open `/api/v1/health` and compare it with the table above. If the address is well and the mails
   say that the service is not ready, the site's Worker got no client address (`CF-Connecting-IP`) with the check's requests
   and answered them with 503. The check sends `X-Real-IP` so that Cloudflare fills it in. The check is of no use until this
   works: it would hide a real failure of the service. Otherwise look at the Worker's cron events.

## Remove

```sh
node deploy/outside-check/outside-check.mjs remove
```

It deletes the Worker with its schedule, memory and address. The operator mail of the host tells after an hour that
the check gives no sign. Look in the dashboard that the Worker and its Durable Object are gone. The sender domain and the verified address stay in Email Service.
