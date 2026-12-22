// Requested companies for tests. Never a runtime dependency.
import {publishRequestedCompany} from './requested-companies.mjs';

/** Puts a researched company into the catalogue, as recording its monitoring does. Returns its ID. */
export function listRequestedCompany({db,feed},candidate) {
  const id=feed.requestCompany(candidate,'fixture');
  publishRequestedCompany(db,id,0);
  return id;
}
