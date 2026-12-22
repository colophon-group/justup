// Requested companies for tests. Never a runtime dependency.
import {publishRequestedCompany,requestedCompanyId,requestedEntry} from './requested-companies.mjs';

/** Publishes the company behind a requester's handle under its entry's own ID, as if that were the source's. Returns the ID. */
export function publishRequest(db,handle) {
  const id=requestedCompanyId(db,handle),{name,websiteUrl}=requestedEntry(db,id);
  publishRequestedCompany(db,id,{catalogueId:id,name,websiteUrl,publishedAt:0});
  return id;
}

/** Puts a researched company into the catalogue, as recording its monitoring does. Returns its ID. */
export function listRequestedCompany({db,feed},candidate) {
  return publishRequest(db,feed.requestCompany(candidate));
}
