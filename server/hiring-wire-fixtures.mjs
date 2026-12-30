// Synthetic fixtures only; never imported by application composition or shipped
// as published news. The fixed clock makes comparison and retry tests repeatable.
export const END='2026-11-02T00:00:00.000Z';
export const AT=Date.parse(END)+3_600_000;
export function wireFixture() {
  return {schemaVersion:1,sourceVersion:'wire-history-v1',snapshotId:'fixture-snapshot',asOf:END,generatedAt:new Date(AT).toISOString(),
    companies:[{id:'fixture-company',name:'Fixture Engineering',url:'https://example.com/'}],
    scopes:[{id:'internal-board',companyId:'fixture-company',revision:'rev-1',trackedSince:'2026-10-01T00:00:00.000Z',lastVerifiedAt:END,coverage:[{start:'2026-10-19T00:00:00.000Z',end:END,state:'complete'}]}],
    postings:[{id:'restricted-old-1',scopeId:'internal-board',firstObserved:'2026-10-20T00:00:00.000Z'},{id:'restricted-old-2',scopeId:'internal-board',firstObserved:'2026-10-25T00:00:00.000Z'},
      {id:'restricted-new-1',scopeId:'internal-board',firstObserved:'2026-10-26T00:00:00.000Z'},{id:'restricted-new-2',scopeId:'internal-board',firstObserved:'2026-10-28T00:00:00.000Z'},{id:'restricted-new-3',scopeId:'internal-board',firstObserved:'2026-11-01T00:00:00.000Z'}]};
}

// A Wire editorial on the real model client over the fake Gemini API. decide
// receives the model's input ({week, metrics, candidates}) and
// the 1-based editorial attempt, and returns the selection or throws
// providerError(...). The default picks the first candidate.
export async function fakeWireEditorial(db,decide,{available=true}={}) {
  const [{ createHiringWireEditorial },{ createFakeModelClient,fakeWireItem },{ GEMINI_PROVIDER,readModelLimits },{ createSpendLedger }]=await Promise.all([
    import('./hiring-wire-editorial.mjs'),import('./model-fake.mjs'),import('./gemini.mjs'),import('./spend-ledger.mjs')]);
  decide??=({candidates})=>({items:[fakeWireItem(candidates[0])]});
  let attempts=0;
  const ledger=createSpendLedger({db,limits:{[GEMINI_PROVIDER]:readModelLimits({})},openedAt:()=>null});
  const editorial=createHiringWireEditorial({client:available?createFakeModelClient({ledger,answers:{hiring_wire:input=>decide(input,attempts)}}):null});
  return {refusal:editorial.refusal,model:editorial.model,generateHiringWire:(...args)=>{attempts++;return editorial.generateHiringWire(...args);},attempts:()=>attempts};
}
