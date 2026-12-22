// Aligned notice copy and common review facts. Read before changing any public policy language.
import site from "../../deploy/frontend/site.json" with { type: "json" };

export const POLICY_LOCALES = ["en", "de", "fr", "it", "es"] as const;
export type PolicyLocale = typeof POLICY_LOCALES[number];
export type PolicyKind = "privacy" | "usage";
/** The day the notices take effect: null until their text is approved, then the date the release goes public. The version, the status
    and the date in every language follow. Without a date the notices are drafts, which no release can contain. */
export const POLICY_DATE: string | null = null;
/** Whether the notices of this build describe Plus and Stripe. It must equal the API's Stripe connection, or the API does not start. */
export const PLUS = false;
/** The two sets never share a version, so an acceptance shows which terms it was for. */
export const policyVersion = (plus: boolean, date = POLICY_DATE) => `${date ?? "draft"}${date ? ".2" : ""}${plus ? "-plus" : ""}`;
export const OPERATOR = "Viktor Shcherbakov";
export const CONTACT = "business@colophon-group.org";
export const LOCALE_NAMES: Record<PolicyLocale, string> = {
  en: "English", de: "Deutsch", fr: "Français", it: "Italiano", es: "Español",
};
export const FACTS = {
  operator: OPERATOR, email: CONTACT, address: "Route d'Oron 5, 1010 Lausanne, Switzerland",
  sessionDays: 30, csrfHours: 1, verificationSender: site.mailSender, verificationMinutes: 10,
  visitorHours: 24, visitorDelayHours: 48, freshDays: 14, postingRetentionDays: 16,
  localRetentionDays: 7, recordRetentionDays: 7, caseRetentionDays: 180, taskRecordDays: 30, spendRetentionDays: 40,
  backupAgeDays: 7, deletionNumberDays: 14, freeWeekRecordDays: 365, unknownCustomerDays: 30,
} as const;

const SECTIONS = {
  privacy: [
    ["section-0", "privacy.operator.heading", ["privacy.operator.intro", "privacy.operator.mail", "privacy.operator.bases"]],
    ["section-1", "privacy.accounts.heading", ["privacy.accounts.login", "privacy.accounts.email", "privacy.accounts.emailRetention", "privacy.accounts.emailConfirmation", "privacy.accounts.session", "privacy.accounts.acceptance", "privacy.accounts.records", "privacy.accounts.tasks", "privacy.accounts.visitor", "privacy.accounts.handoff", "privacy.accounts.access", "privacy.accounts.billing"]],
    ["section-2", "privacy.models.heading", ["privacy.models.interpret", "privacy.models.residual", "privacy.models.sensitive"]],
    ["section-3", "privacy.requests.heading", ["privacy.requests.data", "privacy.requests.evidence", "privacy.requests.coverage"]],
    ["section-4", "privacy.browser.heading", ["privacy.browser.cookies", "privacy.browser.visitor", "privacy.browser.locale", "privacy.browser.state", "privacy.browser.diagnostics"]],
    ["measurement-records", "privacy.measurement.heading", ["privacy.measurement.journey", "privacy.measurement.execution", "privacy.measurement.review"]],
    ["section-5", "privacy.hosting.heading", ["privacy.hosting.processors", "privacy.hosting.email", "privacy.hosting.links"]],
    ["section-6", "privacy.retention.heading", ["privacy.retention.cleanup", "privacy.retention.delete", "privacy.retention.backups", "privacy.retention.deletionList", "privacy.retention.redemption", "privacy.retention.contact", "privacy.retention.rights"]],
    ["section-7", "privacy.scope.heading", ["privacy.scope.children", "privacy.scope.posts", "privacy.scope.transfers"]],
  ],
  usage: [
    ["section-0", "usage.service.heading", ["usage.service.intro"]],
    ["section-1", "usage.access.heading", ["usage.access.admission", "usage.access.email", "usage.access.entitlement", "usage.access.enabled", "usage.access.identity"]],
    ["billing", "usage.billing.heading", ["usage.billing.prices", "usage.billing.renewal", "usage.billing.refunds", "usage.billing.deletion"]],
    ["section-2", "usage.freshness.heading", ["usage.freshness.coverage", "usage.freshness.window", "usage.freshness.stale"]],
    ["section-3", "usage.search.heading", ["usage.search.interpret", "usage.search.partial", "usage.search.visitor"]],
    ["section-4", "usage.companies.heading", ["usage.companies.evidence", "usage.companies.request", "usage.companies.effects"]],
    ["section-5", "usage.responsible.heading", ["usage.responsible.sources", "usage.responsible.behaviour"]],
    ["section-6", "usage.contact.heading", ["usage.contact.help", "usage.contact.terms", "usage.contact.law"]],
  ],
} as const;

/** What only the set with Plus holds. A section without its heading is left out as a whole. */
export const PLUS_KEYS: ReadonlySet<string> = new Set(["privacy.accounts.billing", "usage.billing.heading", "usage.billing.prices", "usage.billing.renewal", "usage.billing.refunds", "usage.billing.deletion"]);
export type PolicySection = readonly [id: string, heading: keyof PolicyCopy, paragraphs: readonly (keyof PolicyCopy)[]];
export function policySections(kind: PolicyKind, plus: boolean): readonly PolicySection[] {
  const shown = (key: string) => plus || !PLUS_KEYS.has(key);
  return (SECTIONS[kind] as readonly PolicySection[]).filter(([, heading]) => shown(heading)).map(([id, heading, paragraphs]) => [id, heading, paragraphs.filter(shown)]);
}

/** The set with Plus. */
export const en = {
  "nav.privacy": "Privacy", "nav.usage": "Terms", "nav.back": "Back to search", "nav.label": "Policy navigation",
  "nav.languages": "Notice language", "brand.label": "Justup — back to search", "eyebrow": "On the record",
  "privacy.title": "Privacy", "usage.title": "Terms",
  "privacy.skip": "Skip to privacy information", "usage.skip": "Skip to the terms",
  "privacy.description": "How Justup handles your data: account, searches, payments and your choices.",
  "usage.description": "Terms for using Justup: access, Plus, cancellation, refunds and your rights.",
  "status.title": "Effective notice", "status.version": "Version", "status.date": "Effective {{effectiveDate}}.",
  "status.body": "This text describes how Justup works from the date below. When it changes, the new text, version and date appear on this page.",
  "footer.privacy": "Read the privacy information", "footer.usage": "Read the terms",
  "privacy.operator.heading": "Who runs Justup?",
  "privacy.operator.intro": "Justup is run by {{operator}}, {{address}}, who is responsible for your data. For privacy questions, write to {{email}}.",
  "privacy.operator.mail": "If you write to us, we receive your address, your message and anything you include. We use them to answer you. We answer from the same mailbox.",
  "privacy.operator.bases": "We use your data to provide what you ask for: an account, a search, a company request or a subscription. We also have a legitimate interest in using it to keep Justup secure, to limit abuse and costs, and to see how well Justup works. We keep payment records where the law requires it.",
  "privacy.accounts.heading": "Your account",
  "privacy.accounts.login": "You sign in with your email address and a one-time code that we send to it. The first sign-in creates your account. There is no password.",
  "privacy.accounts.email": "We send codes for signing in and for deleting your account. We may also write to you when something changes about your access or the terms. These emails go through Resend, which receives your address and the message. We send you no advertising.",
  "privacy.accounts.emailRetention": "We keep your email address until you delete your account. When you ask for a code, we store your address, your language and a hash of the code (a value calculated from it) until you use the code or it expires. When you ask for a sign-in code, we also store the confirmations you gave (your age and the terms) for the same time. We never store the code in readable form.",
  "privacy.accounts.emailConfirmation": "A code is valid for {{verificationMinutes}} minutes. It works once, and only in the browser that asked for it.",
  "privacy.accounts.session": "You stay signed in for {{sessionDays}} days or until you log out. We store a hash of your sign-in token, not the token itself.",
  "privacy.accounts.acceptance": "When you create an account, we record the time, your language, your confirmation that you are at least 18 and legally able to agree, and which versions of the terms and of this notice applied. We delete this record with your account.",
  "privacy.accounts.records": "Your account holds your searches, drafts (search text you have not submitted), the job posts you opened, the companies you follow or unfollowed, your company requests, your language and your search options. Other users cannot see them. You can delete single searches, saved drafts and confirmed company requests. If you reject the company we propose, we delete that company request. We keep everything else until you delete your account.",
  "privacy.accounts.tasks": "Each time you submit a search, we also keep a processing record with the text you sent. We delete it with the search or with your account, and otherwise at the latest about {{taskRecordDays}} days after the processing ends.",
  "privacy.accounts.visitor": "You can search without an account. We then keep your searches, drafts, results and the job posts you opened for {{visitorHours}} hours. Using them does not extend that time. We may delete them earlier when very many people use Justup at once. After that, copies can stay in our backups for up to {{backupAgeDays}} more days. Small remains can stay in our database file, as described under “Storage and deletion”. Reading public pages stores none of this.",
  "privacy.accounts.handoff": "If you sign in within these {{visitorHours}} hours, your searches, drafts and opened job posts move to your account.",
  "privacy.accounts.access": "We store when your free week starts and ends, and until when you have paid.",
  "privacy.accounts.billing": "If you buy Plus, you enter your payment details on a page run by Stripe. We send Stripe a random reference and the plan you chose, not your email address or your searches. We store Stripe's reference numbers for you, your subscription and your payments, together with your plan, its status and the date you have paid up to. We can see the billing details you give Stripe, but not your full card number.",
  "privacy.models.heading": "Searches and AI",
  "privacy.models.interpret": "When you submit a search, we send its text, the previous version of that search, your language and your search options to Anthropic. Its Claude model turns your search into filters. We do not send your account, email address or payment details. If someone submits exactly the same search within 10 minutes, we may reuse the answer. That person learns nothing about you.",
  "privacy.models.residual": "When filters cannot express part of your search, we send that part to TypeSafe in words, together with the title, company and description of public job posts. Its Jev model checks which posts fit. We do not send your account, email address or payment details. We keep the results for up to {{localRetentionDays}} days and reuse them for other people whose search has the same condition. The shared results do not say who asked.",
  "privacy.models.sensitive": "Do not put sensitive personal information in a search or company request. If you do not want AI to read your text, do not submit it. You can still read the public pages.",
  "privacy.requests.heading": "Company requests",
  "privacy.requests.data": "When you request a company, we store the name or website you entered, any details, the company we propose and your answer. We also store whether the request has priority. We first look for the company among those we already know. If we recognise it there, no AI is used.",
  "privacy.requests.evidence": "If we do not recognise the company, we send what you entered and your language to Anthropic. Its Claude model may search the web. Our server then reads pages on the company's official website and sends their text to Claude too. We propose a match, and you confirm it. The website sees a request from our server, not from you.",
  "privacy.requests.coverage": "When you confirm a company, you follow it, unless you unfollowed it before. Until we monitor the company, only people who requested it can see it in Justup, and nobody is told that someone else asked. If all of them delete their request or account before then, we delete the company too. Once we monitor it, its name and website are public. This public information does not name you, and it stays if you delete your request or account.",
  "privacy.browser.heading": "Cookies and your browser",
  "privacy.browser.cookies": "We use only cookies that Justup needs, and none for advertising or analytics. One keeps you signed in for {{sessionDays}} days. One protects your requests against misuse and lasts {{csrfHours}} hour. One links your browser to a code you asked for and lasts {{verificationMinutes}} minutes. If you block cookies, sign-in and search may not work.",
  "privacy.browser.visitor": "If you open Justup without signing in, we set a cookie for {{visitorHours}} hours. It is linked to stored data only once you search or save text. When that data is deleted, we keep a hash of the cookie for about 24 hours, so that the old cookie cannot be used again.",
  "privacy.browser.locale": "If you choose a language without signing in, a cookie remembers it for 1 year. If your account has no language yet, we save that choice to your account when you sign in.",
  "privacy.browser.state": "Your browser also stores the “Reduce motion” setting if you turn it on and, in some browsers, a brief signal that you logged out in another tab. Your searches are stored on our server, not in your browser.",
  "privacy.browser.diagnostics": "Our request log holds a random number, the type of request, its result and how long it took. It does not hold searches, email addresses or IP addresses. Other entries in our logs can hold an internal account number or a Stripe customer or subscription number, for example when a payment matches no account. To limit abuse, we count requests per network: your IPv4 address, or for IPv6 the first part of your address. We hold these counts only in memory, under a hash of the network, and each covers at most 1 hour. For codes, we also count requests per email address in the same way, under a hash of the address, and we keep a count per network, stored under a hash of the network, until the end of the day (UTC). While a search, a company request or a payment step you started waits or runs, we may store a hash of your network with it, not the address. We remove the hash when the processing ends. If you ask for a company by its website, we may also keep a hash of your network with the address of that website for at most 1 hour, to limit how often we look it up. If you delete a company request, we keep the time of that deletion with your account for at most 1 day, because the request still counts towards your limit.",
  "privacy.measurement.heading": "How we measure Justup",
  "privacy.measurement.journey": "For {{recordRetentionDays}} days we keep records of fixed events, such as a search submitted, a job post opened or a hiring report viewed. Each holds the time, your language, your type of access and an internal reference to your account or your temporary searches. They do not hold your search text or email address. We do not record people who only read public pages without signing in.",
  "privacy.measurement.execution": "For {{recordRetentionDays}} days we also keep records of AI use: the type of task, the model, the result, the time it took and the cost. We keep the daily AI cost per account or visitor for up to {{spendRetentionDays}} days to apply spending limits. Both are deleted with your account.",
  "privacy.measurement.review": "When you change a search, we may keep a reference to it, without its text, for {{recordRetentionDays}} days to check quality. We also keep examples that we wrote or stripped of personal details, for up to {{caseRetentionDays}} days. Searches are never copied into these examples automatically.",
  "privacy.hosting.heading": "Other companies involved",
  "privacy.hosting.processors": "Cloudflare delivers the website and carries all traffic to our server, including your IP address. Hetzner hosts the application and the database in Nuremberg, Germany. Anthropic reads searches and company requests. TypeSafe checks job posts against searches. Resend sends our emails. Stripe handles payments. Cloudflare also stores encrypted copies of our backups. Cloudflare and Hetzner may keep their own logs.",
  "privacy.hosting.email": "The emails that Justup sends come from {{verificationSender}}. Some go to us: when a payment needs our attention, for example because it arrived while an account was being deleted, the email names Stripe's reference numbers for it. Resend keeps its own copy of these emails and of the delivery records. Deleting your Justup account does not delete them.",
  "privacy.hosting.links": "Links to job posts and company websites open pages outside Justup. Those sites receive your request and have their own privacy notices.",
  "privacy.retention.heading": "Storage and deletion",
  "privacy.retention.cleanup": "We delete data automatically when its time is up. We keep our own logs for up to {{localRetentionDays}} days. The periods in this notice do not count the copies in our backups, which are described below.",
  "privacy.retention.delete": "You can delete single searches in Justup and your whole account in Settings. We send you a code to confirm the account deletion. We first cancel a running subscription. Then we delete your account, sign-ins, searches, drafts, company requests and your results, the lists of job posts you opened and companies you follow, and the records of your free or paid access. Copies in our backups stay for up to {{backupAgeDays}} more days, as described below. Small remains can stay in unused parts of our database file until they are overwritten. Justup cannot show or use them. AI results that another person's search also uses stay until they are {{localRetentionDays}} days old. They do not say who asked. If you used a free week, we keep one record of it, as described below. Stripe and Resend keep their own records. If Stripe tells us about a customer who has no account here, for example after you deleted yours, we keep the Stripe customer number for {{unknownCustomerDays}} days, so that we notice a payment that should have stopped. We do the same with the number of a disputed payment that matches no account.",
  "privacy.retention.backups": "We make a backup every day and keep each one for up to {{backupAgeDays}} days, on our server and, encrypted, at Cloudflare. A backup is a copy of the whole database. We use it only to restore the service, and we do not change it when something is deleted. After you delete your account, the backups made before that still hold everything that was in it, such as your email address, searches and company requests. The last of them is deleted within {{backupAgeDays}} days of your deletion. The same applies when you delete a single search, when data from a visit without an account expires and when any other data reaches the end of its time.",
  "privacy.retention.deletionList": "So that a restored backup does not bring deleted data back, we keep a list of the random numbers of deleted accounts, searches, company requests and drafts, each with the time of the deletion. A number stays on the list for {{backupAgeDays}} days. Each backup also holds a copy of the list, and every hour we send an encrypted copy to Cloudflare. We delete each copy within {{backupAgeDays}} days. In all, such a number can exist for up to {{deletionNumberDays}} days after the deletion. If this list is ever damaged, we replace it and keep the damaged copy for at most one more day. If we lose the whole server, the deletions made after the last copy are missing from the list. You may then have to delete that data again.",
  "privacy.retention.redemption": "The free week is available once per email address. It starts when you create your account. We then store a hash of your address and the date the week ends. We keep both until {{freeWeekRecordDays}} days after that date, even if you delete your account. This prevents a second free week during that time. For this check, name+jobs@example.com counts as name@example.com, and dots in Gmail addresses do not count. We can check whether a given address matches the hash, but we cannot read the address from it.",
  "privacy.retention.contact": "For a copy of your data, a correction or a deletion, write to {{email}}. Justup has no download button. We may first check that the account is yours.",
  "privacy.retention.rights": "Depending on the law that applies to you, you can ask for access, correction, deletion, restriction or a copy of your data, or object to its use. You can complain to the Swiss Federal Data Protection and Information Commissioner or to the data protection authority of your country.",
  "privacy.scope.heading": "Age, job posts and other countries",
  "privacy.scope.children": "Justup is not meant for children. You must be at least 18 to create an account or buy Plus.",
  "privacy.scope.posts": "Job posts can contain names or contact details, for example a recruiter's. We copy public job posts from Jobseek, delete them about {{postingRetentionDays}} days after they were first seen and send some of them to TypeSafe, as described above. We do not store their descriptions. We read a description only when the AI filter checks the post. If a post is about you, write to {{email}}.",
  "privacy.scope.transfers": "Some of the companies named in this notice process data outside Switzerland and the European Economic Area, including in the United States.",
  "usage.service.heading": "About Justup",
  "usage.service.intro": "Justup is run by {{operator}}, {{address}}. It helps you find recent job posts from company career pages. These terms apply when you use Justup.",
  "usage.access.heading": "Access and your account",
  "usage.access.admission": "Anyone can read the public pages and search. To create an account or buy Plus, you must be at least 18 and legally able to agree to these terms.",
  "usage.access.email": "You sign in with a one-time code sent to your email address. Each address has its own account. Use your own address and keep your mailbox secure: anyone who can read it can sign in.",
  "usage.access.entitlement": "Without full access, you see matches that are at least {{visitorDelayHours}} hours old. A free week or Plus also shows the newest ones and all breakdowns in the hiring reports, and your company requests are handled first. The free week starts when you create your account. It lasts 7 days, needs no card and does not turn into a paid plan. You get it once per email address. If you delete your account and create it again, no new week starts until {{freeWeekRecordDays}} days after the first one ended.",
  "usage.access.enabled": "Searches and company requests have daily limits. Some features depend on other companies and can be unavailable for a time. We may change or end features. Your rights from a paid period and under the law remain.",
  "usage.access.identity": "We may suspend access in case of abuse, fraud or a security risk.",
  "usage.billing.heading": "Plus, payment and refunds",
  "usage.billing.prices": "Plus costs USD 3 a week or USD 10 a month. The seller is {{operator}}, {{address}}. You pay by card on a page run by Stripe, which shows the price and the billing period before you confirm. We always charge in US dollars. Your bank may charge for converting the currency. We do not add tax to the price.",
  "usage.billing.renewal": "Plus renews every week or every month until you cancel. You can cancel at any time in Justup and keep Plus until the end of the period you paid for. Until then you can turn renewal back on. If a renewal payment fails, full access stops at the end of the period you paid for. It returns if the payment succeeds within 3 days on the weekly plan or 14 days on the monthly plan. If it does not succeed in that time, we cancel the subscription. If you cancel after a failed payment, Plus ends at once.",
  "usage.billing.refunds": "If you ask within 14 days of your first purchase, we refund it. Write to {{email}}. We do not refund part of a period. When we refund your latest payment in full, Plus ends and does not renew. If you dispute a payment with your bank, Plus runs until the end of the paid period and does not renew. Your rights under the law remain.",
  "usage.billing.deletion": "If you delete your account, your subscription ends at once and the rest of the paid period is lost.",
  "usage.freshness.heading": "Fresh job posts, limited coverage",
  "usage.freshness.coverage": "Justup covers the companies in its catalogue. Every hour it reads job posts from Jobseek's public job search, which collects them from company career pages. It does not show the whole job market.",
  "usage.freshness.window": "Results are sorted newest first and are at most {{freshDays}} days old. The age counts from when a post was first seen, which can be later than when the employer published it.",
  "usage.freshness.stale": "We stop showing a post when we learn that it is closed, or when it is too old. If our job data stops being updated, we show when it was last updated and keep showing posts for up to 24 hours after that. Then results pause until the next update. A job can close before we notice.",
  "usage.search.heading": "How search works",
  "usage.search.interpret": "When you submit a search, AI reads it. Anthropic's Claude turns it into filters. If filters are not enough, TypeSafe's Jev checks the job posts. AI can misunderstand you, miss a good job or show a poor match. Read the employer's post before you decide.",
  "usage.search.partial": "If we can use only part of your search, we show you what is missing and ask before we apply the part we can use. If we cannot read a search, your last one stays in place.",
  "usage.search.visitor": "Without an account, your searches last {{visitorHours}} hours and depend on a cookie. If you delete the cookie, you lose them. If you sign in before they expire, they move to your account.",
  "usage.companies.heading": "Company pages and requests",
  "usage.companies.evidence": "Company pages show what we know from job posts and public sources. If something is missing there, we do not know it.",
  "usage.companies.request": "You can ask us to add a company. If we do not recognise it among the companies we already know, we use AI and the company's official website to propose a match. Check that it is the right company before you confirm.",
  "usage.companies.effects": "When you confirm a company, you follow it, unless you unfollowed it before. Until we monitor it, it shows as “Being added”, and only to people who requested it. We do not promise that we will monitor it, or when.",
  "usage.responsible.heading": "Applying and fair use",
  "usage.responsible.sources": "Links to job posts lead to other websites with their own terms. You apply there, not on Justup. A post does not guarantee that the job is still open.",
  "usage.responsible.behaviour": "Use Justup lawfully. Do not pretend to be someone else, collect data from Justup automatically, disrupt the service or get in the way of other people. Do not put sensitive personal information in searches or company requests.",
  "usage.contact.heading": "Questions, liability and law",
  "usage.contact.help": "For questions, mistakes, cancellation or refunds, write to {{email}}. Postal address: {{operator}}, {{address}}.",
  "usage.contact.terms": "We do not guarantee that Justup is always available, lists every job or gets you a job. We are liable as the law provides.",
  "usage.contact.law": "Swiss law applies, and the courts of Lausanne have jurisdiction. If you are a consumer, you keep the protection and the courts that the law of your country gives you. If the language versions differ, the English one applies where the law allows it.",
} as const;

/** The paragraphs that read differently without Plus. */
export const enWithoutPlus = {
  "privacy.description": "How Justup handles your data: account, searches and your choices.",
  "privacy.operator.bases": "We use your data to provide what you ask for: an account, a search or a company request. We also have a legitimate interest in using it to keep Justup secure, to limit abuse and costs, and to see how well Justup works.",
  "privacy.accounts.access": "We store when your access started and a date 7 days later. Your access does not end on that date. “Storage and deletion” says what the date is for.",
  "privacy.models.interpret": "When you submit a search, we send its text, the previous version of that search, your language and your search options to Anthropic. Its Claude model turns your search into filters. We do not send your account or email address. If someone submits exactly the same search within 10 minutes, we may reuse the answer. That person learns nothing about you.",
  "privacy.models.residual": "When filters cannot express part of your search, we send that part to TypeSafe in words, together with the title, company and description of public job posts. Its Jev model checks which posts fit. We do not send your account or email address. We keep the results for up to {{localRetentionDays}} days and reuse them for other people whose search has the same condition. The shared results do not say who asked.",
  "privacy.browser.diagnostics": "Our request log holds a random number, the type of request, its result and how long it took. It does not hold searches, email addresses or IP addresses. Other entries in our logs can hold an internal account number. To limit abuse, we count requests per network: your IPv4 address, or for IPv6 the first part of your address. We hold these counts only in memory, under a hash of the network, and each covers at most 1 hour. For codes, we also count requests per email address in the same way, under a hash of the address, and we keep a count per network, stored under a hash of the network, until the end of the day (UTC). While a search or a company request you started waits or runs, we may store a hash of your network with it, not the address. We remove the hash when the processing ends. If you ask for a company by its website, we may also keep a hash of your network with the address of that website for at most 1 hour, to limit how often we look it up. If you delete a company request, we keep the time of that deletion with your account for at most 1 day, because the request still counts towards your limit.",
  "privacy.hosting.processors": "Cloudflare delivers the website and carries all traffic to our server, including your IP address. Hetzner hosts the application and the database in Nuremberg, Germany. Anthropic reads searches and company requests. TypeSafe checks job posts against searches. Resend sends our emails. Cloudflare also stores encrypted copies of our backups. Cloudflare and Hetzner may keep their own logs.",
  "privacy.hosting.email": "The emails that Justup sends come from {{verificationSender}}. Resend keeps its own copy of these emails and of the delivery records. Deleting your Justup account does not delete them.",
  "privacy.retention.delete": "You can delete single searches in Justup and your whole account in Settings. We send you a code to confirm the account deletion. We then delete your account, sign-ins, searches, drafts, company requests and your results, the lists of job posts you opened and companies you follow, and the records of your access. Copies in our backups stay for up to {{backupAgeDays}} more days, as described below. Small remains can stay in unused parts of our database file until they are overwritten. Justup cannot show or use them. AI results that another person's search also uses stay until they are {{localRetentionDays}} days old. They do not say who asked. We keep a hash of your address and one date, as described below. Resend keeps its own records.",
  "privacy.retention.redemption": "When you create your account, we store a hash of your address and the date 7 days later. We keep both until {{freeWeekRecordDays}} days after that date, even if you delete your account. This lets us give an offer for new accounts only once per email address. For this check, name+jobs@example.com counts as name@example.com, and dots in Gmail addresses do not count. We can check whether a given address matches the hash, but we cannot read the address from it.",
  "privacy.scope.children": "Justup is not meant for children. You must be at least 18 to create an account.",
  "usage.description": "Terms for using Justup: access, searches, company requests and your rights.",
  "usage.access.admission": "Anyone can read the public pages and search. To create an account, you must be at least 18 and legally able to agree to these terms.",
  "usage.access.entitlement": "Without an account, you see matches that are at least {{visitorDelayHours}} hours old. With an account, you also see the newest ones and all breakdowns in the hiring reports. We can change what an account includes. If you then see less, we tell you by email before the change.",
  "usage.access.enabled": "Searches and company requests have daily limits. Some features depend on other companies and can be unavailable for a time. We may change or end features. Your rights under the law remain.",
  "usage.contact.help": "For questions or mistakes, write to {{email}}. Postal address: {{operator}}, {{address}}.",
} as const;
export type PolicyCopy = Record<keyof typeof en, string>;
export type WithoutPlusCopy = Record<keyof typeof enWithoutPlus, string>;
