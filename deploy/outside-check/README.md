---
summary: The scheduled Cloudflare Worker that watches the site from outside and mails the operator.
read_when: Deploying, proving or removing the outside check, or changing what it calls a problem.
---

# Outside check

The Worker `justup-outside-check` asks for the public page and `/api/v1/health` every five minutes. It mails the operator
when a problem starts, once a day while it lasts, when it is over, and when the build ID at `/api/v1/version` changes. It uses
nothing on the host, so it also speaks when the host cannot.

| Problem | When |
| --- | --- |
| The site does not answer | The page is not 200 with HTML, or the health address gives no JSON with 200 or 503 |
| The service is not ready | `ready` or the `ok` of a part in `CHECKS` of [`health.mjs`](../frontend/health.mjs) is not true, or the JSON is not from the API |
| No new listings | No import was accepted, or the last one ended more than 6 hours ago |
| Listings are paused | `coverage.stale` is true |

The first two count after four failed tries a minute apart, so a deployment is no problem. A dead host is told 3 to 9
minutes after it dies.

- `look.mjs` holds the rules, `worker.mjs` the schedule handler and the Durable Object that keeps what was told, and
  `outside-check.mjs` the commands. [`health.mjs`](../frontend/health.mjs) reads the health answer, and
  `server/alert-mail.mjs` sends the mail.
- The mail about a build names the old and the new ID. Each deployment and rollback of the host is told; without either,
  someone else may have changed what runs. It repeats what the site says of itself, so it does not prove what runs there.
  A site that is down or names no build has not changed. On a day that had a mail, it waits for the next mail about a
  problem or for the next day, so that builds do not use up the mails. It then names the last ID told, the newest one and
  how many came between.
- The first mail of a UTC day repeats every problem that is still open, with the time it was first seen, so nothing else can use
  up that mail. Each mail says what readers notice and what to do, and its subject names the most serious problem.
- It sends at most 3 mails a UTC day; the third says so, and the next day begins with the state.
  They count toward `JUSTUP_MAIL_ALERT_RESERVE_DAILY` and `JUSTUP_MAIL_ALERT_RESERVE_MONTHLY` of the [host](../host/settings.md): 3 and 93.
- When its memory fails, it sends one mail a day that covers every problem, and does not tell when they end. A site that is
  well gets no mail then, and a new build stays untold while the memory cannot be read. If it can read its memory but not
  write that a problem ended, one mail a day says so while the site is well. A problem that starts on that day may stay untold. A new build
  that it cannot write is told once a day. Only a memory that fails on a day that already had mails can
  bring more than three.
- A mail that Resend does not take is sent again at the next look, and Resend delivers a repeated one once. After three
  refusals the next thing to tell replaces it, with everything that is wrong then.
- It cannot tell that Cloudflare or Resend is down, that its own schedule stopped, or that search, sign-in or payment
  fails. Cloudflare lists each run under the Worker's cron events; a run whose mail or memory failed is an error there. Its log gives the
  status Resend answered: 401 or 403 for a key that does not work, 429 for a used-up quota.

Run `node --test deploy/outside-check/*.test.mjs`. The tests use no network.

## Deploy

Check in the Cloudflare dashboard that the account has a free cron schedule: the free plan has five. Then, from a clean
checkout of the released commit, which has to be on `main` as last fetched:

```sh
node deploy/outside-check/outside-check.mjs deploy
```

It reads these from the environment and uploads code, schedule, memory and secrets together:

- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, as for the [site](../frontend/README.md#site). The token needs
  Workers Scripts edit on the account.
- `JUSTUP_ALERT_RESEND_API_KEY`, a Resend sending key, and `JUSTUP_ALERT_EMAIL`, the operator's address. They are secrets
  of this Worker, not [host settings](../host/settings.md). Deploy again after either changes.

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

It deletes the Worker with its schedule, memory and secrets. Look in the dashboard that the Worker and its Durable Object are
gone. The Resend key stays valid.
