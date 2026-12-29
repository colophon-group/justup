---
summary: The command that compares a Stripe account with the billing catalogue and creates what is missing.
read_when: Setting up Stripe for a site, changing a price, the portal or the webhook events, or checking an account.
---

# Stripe catalogue

[`server/plus-catalogue.mjs`](../../server/plus-catalogue.mjs) defines what Justup sells and the Stripe objects that
needs: the product, one price per plan, the customer portal configuration and the webhook endpoint with its events.
`catalogue.mjs` compares that file with one Stripe account:

```sh
node deploy/stripe/catalogue.mjs check --mode test --account acct_… --origin https://…
node deploy/stripe/catalogue.mjs apply --mode test --account acct_… --origin https://… --secret-file <new file>
```

`--origin` is the address of the site. The portal's links and the webhook address are made from it, so each site has its
own portal configuration and endpoint. The key is read only from `STRIPE_CATALOGUE_KEY`; enter it without leaving it in the
shell history: `read -rs STRIPE_CATALOGUE_KEY && export STRIPE_CATALOGUE_KEY`. No key or webhook secret is ever printed.

Create a restricted key for this command alone, with write access to products, prices, the customer portal and webhook
endpoints, read access to the account, and nothing else. A full secret key also works. Delete the key in the Dashboard afterwards.
It is not the key of the server.

| Command | Does |
| --- | --- |
| `check` | Only reads. One line per object: `same`, `missing`, or `differs` with each field, the wanted and the found value. Then the list of what `apply` would do, with the fields of each object. Accepts `--adopt-product` to try an adoption. |
| `apply` | Prints the same, does what the list says, reads everything again and prints the [values to enter](#settings). |

Both exit with 0 when everything is the same, 1 when something is missing or differs, and 2 when they refused to run or
Stripe did not answer. `apply` never changes or deletes an object that differs, and never chooses between two that match:
correct those by hand in Stripe. While the product differs, no price is created.

The endpoint receives the events of every business in the account, not only those of Justup. Run `apply` on the live account only on
the day the server goes live; until then every delivery fails.

Other products and prices in the account are left alone and not reported. The exception: while the product is not settled, a
warning names every active product under another name with a price that fits a plan.

Adaptive Pricing must be off, in the [payment settings](https://dashboard.stripe.com/settings/adaptive-pricing). Stripe's API does not show this setting, so the command cannot check it. While it is on, the page of an unpaid invoice offers the reader's own currency. The payment still counts, and the server reports `payment_in_local_currency` ([billing](../../docs/account-billing.md)).

The command shows the tax code and the prices' tax behaviour without comparing them. It does not see the settings of the
account. Check these by eye in the Dashboard: the public business name, the support address, and the text on card statements, which is
`JUSTUP PLUS` on the product (`STATEMENT_TEXT`).

## Settings

The server accepts Stripe's test mode only. These are its [billing settings](../../docs/account-billing.md):

| Output of `apply` | Setting |
| --- | --- |
| Stripe account | `JUSTUP_STRIPE_TEST_ACCOUNT_ID` |
| price weekly, price monthly | `priceId` of each plan in `JUSTUP_STRIPE_TEST_OFFERS`, with the currency and amount of `server/plus-catalogue.mjs` |
| The secret file | `JUSTUP_STRIPE_TEST_WEBHOOK_SECRET` |
| portal configuration | None. `JUSTUP_STRIPE_TEST_PORTAL_CONFIGURATION_ID` must name a configuration that allows cancelling, and this one does not. |

## Live mode

The mode is always given, the key must belong to it, and every object Stripe returns must too. The first line of the output names the mode. `apply --mode live` also
needs `--create-in-live`, a terminal, and the account id typed in after it has printed what it will create.

## How objects are found

| Object | Found by |
| --- | --- |
| Product | Its metadata `justup_catalogue=plus`. |
| Price | Its lookup key, also when it is archived: archiving a price stops its sales, and `apply` does not make it again. |
| Portal configuration | Active, with the hash of its definition as metadata. A changed definition makes a new one beside the old. |
| Webhook endpoint | Its address, API version and events. Another enabled endpoint at the same address is listed to be disabled by hand, because the server knows one webhook secret. |

A product or price that was made by hand has neither mark. It is reported as different, and nothing is created beside
it. `apply --adopt-product prod_…` sets the metadata on that product and the lookup key on its one active price that fits each
plan. It stops without a change when the product differs in
anything else, when two prices fit a plan, or when the one that fits has another lookup key.

## Webhook secret

Stripe gives the endpoint's secret once, when it is created. `apply` writes it to `--secret-file`, a new file that only you can
read, outside every Git checkout. Move it to the secret store and delete the file. If the endpoint exists but the
secret was lost, reveal it in the Stripe Dashboard.

## After an interruption

When the answer to a creation is lost, the command stops and says that the outcome is unknown. Run `check`: an object that was created is
found. Every creation has an idempotency key made from its definition, for which Stripe repeats the first answer for at
least 24 hours. So an object that was removed by hand, or a creation that Stripe answered with a server error, may
need that long before `apply` can create it.

## Change a price

Prices in Stripe cannot change their amount. In `server/plus-catalogue.mjs`, add a line with a new lookup key and
`current: true`, and set the old line to `current: false`. Never delete a line that was sold. `apply` then creates the new price.

`catalogue.test.mjs` runs the command against `stripe-stand-in.mjs`, which follows the pages of Stripe's documentation it names.
