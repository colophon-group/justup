// Requested companies for tests. Never a runtime dependency.
import {publishRequestedCompany,requestedCompanyId} from './requested-companies.mjs';

/** Publishes the company behind a requester's handle. Returns its catalogue ID. */
export function publishRequest(db,handle) {
  const id=requestedCompanyId(db,handle);
  publishRequestedCompany(db,id,0);
  return id;
}

/** Puts a researched company into the catalogue, as recording its monitoring does. Returns its ID. */
export function listRequestedCompany({db,feed},candidate) {
  return publishRequest(db,feed.requestCompany(candidate));
}
