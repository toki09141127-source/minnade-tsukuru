// Private Stripe TEST reuse core. Never opens Checkout, grants access or writes a receipt.
// Runtime adapter must authenticate all three ports from trusted server-owned sources.
const liveTargets=new Set(['01','02','03','06','07','08','10','11','13','14','15']);
const kinds=new Set(['checkout.session.completed','invoice.paid','invoice.payment_failed','customer.subscription.deleted','charge.refunded']);
const id=(s,p)=>typeof s==='string'&&new RegExp('^'+p+'_[A-Za-z0-9]{1,160}$').test(s);
const digest=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const sameKeys=(a,b,ks)=>ks.every(k=>a[k]===b[k]);
const date=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(s)?Date.parse(s):NaN;
const result=(state)=>Object.freeze({state});
const known=(s)=>typeof s==='string'&&s.trim().length>0;
const fields=['environment','business','account','product','price','currency','amount','cadence'];
const glue=[...fields,'ownerDigest','orderId','contractId'];
const saleModes=Object.freeze({'01':['month','year'],'02':['month'],'03':['month'],'06':['month'],'07':['month'],'08':['month'],'10':['month'],'11':['month'],'13':['once'],'14':['once'],'15':['month','once']});
const recurring=c=>c==='month'||c==='year';
// 09 uses its own Connect adapter with seller/charge/liability checks, never this direct-merchant function.
const expectedOk=e=>e?.environment==='test'&&liveTargets.has(e.business)&&id(e.account,'acct')&&id(e.product,'prod')&&id(e.price,'price')&&e.currency==='jpy'&&
  Number.isSafeInteger(e.amount)&&e.amount>0&&saleModes[e.business]?.includes(e.cadence)===true;
export function makeBeezTestSaleDecision({enabled=false,expected,readOwner,readSignedReceipt,readCanonical,now=Date.now}={}){
 const config=expectedOk(expected)?Object.freeze(Object.fromEntries(fields.map(k=>[k,expected[k]]))):null;
 return async function compare(requestContext){
  if(enabled!==true||!config||![readOwner,readSignedReceipt,readCanonical,now].every(x=>typeof x==='function'))return result('closed');
  const ownerOk=(a,t)=>a?.test===true&&a.nativeSessionVerified===true&&a.business===config.business&&digest(a.ownerDigest)&&known(a.sessionRevision)&&Number.isSafeInteger(a.expiresAt)&&Number.isSafeInteger(t)&&a.expiresAt>t;
  try{
   const first=await readOwner(requestContext);
   if(!ownerOk(first,now()))return result('closed');
   const pinned=Object.freeze({business:first.business,ownerDigest:first.ownerDigest,sessionRevision:first.sessionRevision,expiresAt:first.expiresAt});
   const entry=await readSignedReceipt({owner:pinned,expected:config});
   const e=entry?.event&&Object.freeze(Object.fromEntries([...glue,'eventId','kind','objectId','observedAt'].map(k=>[k,entry.event[k]])));
   if(entry?.signatureVerified!==true||entry?.source!=='stripe-test-journal'||!e||!sameKeys(e,config,fields)||e.ownerDigest!==pinned.ownerDigest||
      !id(e.orderId,'cs_test')||!id(e.contractId,recurring(config.cadence)?'sub':'pi')||
      !id(e.eventId,'evt')||!kinds.has(e.kind)||!Number.isSafeInteger(date(e.observedAt))||date(e.observedAt)>now())return result('closed');
   const canonical=await readCanonical({expected:config,owner:pinned,orderId:e.orderId,contractId:e.contractId,eventId:e.eventId});
   const fresh=await readOwner(requestContext),t=now();
   if(!ownerOk(fresh,t)||!sameKeys(fresh,pinned,['business','ownerDigest','sessionRevision','expiresAt'])||
      canonical?.source!=='stripe-test-canonical'||!sameKeys(e,canonical,glue)||canonical.eventId!==e.eventId||
      canonical.eventKind!==e.kind||canonical.eventObjectId!==e.objectId||canonical.livemodeVerifiedFalse!==true)return result('closed');
   const monthly=recurring(config.cadence);
   const objOK={
    'checkout.session.completed':e.objectId===e.orderId,
    'invoice.paid':monthly&&id(e.objectId,'in'),
    'invoice.payment_failed':monthly&&id(e.objectId,'in'),
    'customer.subscription.deleted':monthly&&e.objectId===e.contractId,
    'charge.refunded':id(e.objectId,'ch')
   };
   if(!objOK[e.kind]||!Number.isSafeInteger(canonical.amountRefunded)||canonical.amountRefunded<0||canonical.amountRefunded>config.amount)return result('closed');
   if(e.kind==='charge.refunded'&&canonical.amountRefunded===0)return result('closed');
   if(canonical.amountRefunded===config.amount||canonical.terminal===true)return Object.freeze({state:'terminal',atomicDedupeKey:config.business+':'+e.eventId,ownerDigest:pinned.ownerDigest,orderId:e.orderId,contractId:e.contractId});
   if(canonical.amountRefunded>0)return result('policy-unresolved');
   if(e.kind==='invoice.payment_failed'||e.kind==='customer.subscription.deleted'||canonical.paid!==true)return result('closed');
   if(monthly&&(!Number.isSafeInteger(canonical.accessUntil)||t>=canonical.accessUntil))return result('closed');
   // Candidate only. The host must apply an atomic unique event check and monotonic transition.
   return Object.freeze({state:'eligible',atomicDedupeKey:config.business+':'+e.eventId,ownerDigest:pinned.ownerDigest,orderId:e.orderId,contractId:e.contractId,accessUntil:monthly?canonical.accessUntil:null});
  }catch{return result('closed');}
 };
}

// Canonical billing GET uses existing verified server auth, but a service must supply the exact dedicated TEST ledger/Stripe ports.
export async function comparePrivate01Monthly({enabled=false,authActor,readAuthActor,expected,ports,clock=Date.now}={}){
 if(enabled!==true||!expected||expected.business!=='01'||expected.environment!=='test'||
    !['month','year'].includes(expected.cadence)||typeof readAuthActor!=='function'||typeof authActor?.id!=='string'||
    typeof ports?.verifyNativeProof!=='function'||typeof ports?.readSignedReceipt!=='function'||typeof ports?.readCanonical!=='function')return result('closed');
 const subject=authActor.id;
 const run=makeBeezTestSaleDecision({enabled:true,expected,now:clock,readSignedReceipt:ports.readSignedReceipt,readCanonical:ports.readCanonical,
  readOwner:async ()=>{
    const authenticated=await readAuthActor();
    if(authenticated?.id!==subject)return null;
    const proof=await ports.verifyNativeProof({authenticatedUserId:subject, business:'01', environment:'test'});
    return proof?.authenticatedUserId===subject?proof:null;
  }});
 return run(null);
}
export async function private01BillingGate(authActor, readAuthActor) {
 // Existing runtime has no exact 01 journal/canonical port. Never use legacy broad Supabase owner
 // or browser-requested order identifiers to pretend this TEST-only composition is operational.
 return comparePrivate01Monthly({authActor,readAuthActor,enabled:false});
}
