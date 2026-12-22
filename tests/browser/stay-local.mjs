// The browser's part of the block on other machines (scripts/stay-local.mjs). playwright.config.mjs uses it, so specs need
// nothing of their own.
import { chromium, test } from '@playwright/test';
import { attempts, describe, isLocal, nameTests, record } from '../../scripts/stay-local.mjs';

// The browser knows no host but this machine. Answers from `page.route` come before this rule and never leave the browser.
export const LOCAL_ONLY = '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]';

const currentTest = () => { try { return test.info().titlePath.join(' > '); } catch { return undefined; } };

// Loaded with the configuration, in the runner and in each worker, before a worker starts its browser.
export function guardBrowsers() {
  nameTests(currentTest);
  const { launch } = chromium;
  chromium.launch = async (...options) => {
    const browser = await launch.apply(chromium, options), { newContext } = browser;
    browser.newContext = async (...settings) => {
      // A context belongs to the test that opens it, also when its last request fails after the test.
      const context = await newContext.apply(browser, settings), name = currentTest();
      context.on('requestfailed', request => {
        const { hostname } = new URL(request.url());
        if (!isLocal(hostname) && request.failure()?.errorText === 'net::ERR_NAME_NOT_RESOLVED') record(hostname, name);
      });
      return context;
    };
    return browser;
  };
}

// Playwright calls this once after all tests. An error here fails the run.
export default function failOnAttempts() {
  const found = attempts();
  if (found.length) throw new Error(`These tests tried to reach another machine:\n${describe(found)}\nUse page.route or a local server.`);
}
