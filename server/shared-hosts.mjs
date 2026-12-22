// Hosts below which each name belongs to somebody else. Read when deciding
// whether two web addresses can stand for the same company.

/** Recruiting services: no address on them is a company's official website. */
export const RECRUITING_HOSTS = Object.freeze(['greenhouse.io', 'lever.co', 'workdayjobs.com', 'myworkdayjobs.com', 'smartrecruiters.com', 'ashbyhq.com',
  'bamboohr.com', 'recruitee.com', 'personio.com', 'personio.de', 'teamtailor.com', 'icims.com', 'jobvite.com', 'successfactors.com', 'oraclecloud.com']);
// More recruiting services, and services on which anyone can publish a site.
const PUBLISHING_HOSTS = ['workable.com', 'apply.workable.com', 'breezy.hr', 'applytojob.com', 'join.com', 'softgarden.io', 'pinpointhq.com', 'zohorecruit.com',
  'github.io', 'gitlab.io', 'wordpress.com', 'blogspot.com', 'wixsite.com', 'webflow.io', 'squarespace.com', 'weebly.com', 'notion.site', 'myshopify.com',
  'netlify.app', 'vercel.app', 'pages.dev', 'workers.dev', 'herokuapp.com', 'web.app', 'firebaseapp.com', 'azurewebsites.net', 'cloudfront.net', 'amazonaws.com',
  'sites.google.com', 'substack.com', 'medium.com'];
const SHARED = new Set([...RECRUITING_HOSTS, ...PUBLISHING_HOSTS]);

/** Whether the names below `host`, or the pages on it, belong to different customers. */
export const isSharedHost = (host) => SHARED.has(host);
const under = (host, root) => host === root || host.endsWith(`.${root}`);
export const isRecruitingHost = (host) => RECRUITING_HOSTS.some((root) => under(host, root));

/** The hosts above `host` that can belong to the same company: for `jobs.eu.example.org` those are `eu.example.org` and `example.org`. */
export function parentHosts(host) {
  const labels = host.split('.'), parents = [];
  if (isSharedHost(host)) return parents;
  for (let index = 1; index < labels.length - 1; index++) {
    const parent = labels.slice(index).join('.');
    if (isSharedHost(parent)) break;
    parents.push(parent);
  }
  return parents;
}
