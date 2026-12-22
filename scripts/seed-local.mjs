// Reset the local store in .justup/local and fill it with synthetic data. See README "Run it locally".
import { seedLocalStore } from '../server/local-seed.mjs';
import { LOCAL_API_PORT, LOCAL_ORIGIN } from '../server/local-runtime.mjs';
import { connect } from 'node:net';

// Seeding replaces the store under a running local API; refuse instead.
const running = await new Promise(resolve => connect(LOCAL_API_PORT, '127.0.0.1').once('connect', function () { this.destroy(); resolve(true); }).once('error', () => resolve(false)));
if (running) { console.error(`Something is listening on 127.0.0.1:${LOCAL_API_PORT}. Stop \`npm run local\` before seeding.`); process.exit(1); }
const seeded = await seedLocalStore();
console.log(`Seeded ${seeded.paths.dbPath}
  ${seeded.postings} postings from the last 14 days
  ${seeded.companies.imported} imported companies, ${seeded.companies.requested} requested companies

Start the site with \`npm run local\` and open ${LOCAL_ORIGIN}.
Without signing in you are a visitor. To sign in as an account, choose "Sign in" and enter its address.
\`npm run local\` prints the code. Any other address creates a new account.
${seeded.accounts.map(account => `  ${account.email.padEnd(24)} ${account.description}`).join('\n')}`);
