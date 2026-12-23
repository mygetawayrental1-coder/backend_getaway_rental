const { error, quoteMinor } = require('./checkoutPolicy');

const LEGACY = 'LEGACY';
const PREPAID = 'PREPAID';
const dated = sub => ['PREPAID','RECURRING','MANUAL'].includes(sub?.billingModel);
const MAX_MINOR = 2147483647;
function interval(duration) {
  const name = String(duration || '').trim().toLowerCase();
  if (name === 'monthly') return 'MONTH';
  if (name === 'yearly' || name === 'annual' || name === 'annually') return 'YEAR';
  throw error(400,'This plan does not have a supported billing period.');
}
function asDate(value) {
  const date = value instanceof Date || typeof value === 'string' || typeof value === 'number' ? new Date(value) : new Date(NaN);
  if (!Number.isFinite(date.getTime()) || value == null) throw error(400,'Invalid billing date.');
  return date;
}
function periodEnd(start, cadence) {
  const d = asDate(start);
  if (!['MONTH','YEAR'].includes(cadence)) throw error(400,'Unsupported billing interval.');
  const day=d.getUTCDate();
  const result = new Date(d);
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth()+(cadence==='MONTH'?1:12));
  const last = new Date(result);
  last.setUTCMonth(last.getUTCMonth()+1,0);
  result.setUTCDate(Math.min(day,last.getUTCDate()));
  return result;
}
function isCurrent(sub, at=new Date()) {
  return !!sub && sub.status==='ACTIVE' && (!dated(sub) || asDate(sub.endDate)>asDate(at));
}
function unusedCreditMinor(sub, at=new Date()) {
  if (!dated(sub) || !isCurrent(sub,at)) return 0;
  const paid=sub.billingPaidMinor;
  if (!Number.isInteger(paid) || paid<0 || paid>MAX_MINOR) throw error(409,'Billing history requires review.');
  const start=asDate(sub.startDate).getTime(), end=asDate(sub.endDate).getTime(), now=asDate(at).getTime();
  if(end<=start) throw error(409,'Invalid billing period.');
  // Exact integer arithmetic: never credit more than the recorded amount actually paid.
  return Number(BigInt(paid)*BigInt(Math.max(0,Math.min(end-start,end-now)))/BigInt(end-start));
}
function previewChange(sub, plan, at=new Date()) {
  if (!sub || !isCurrent(sub,at)) throw error(409,'An active subscription is required.');
  if (!plan || plan.status!=='Active') throw error(404,'Plan is unavailable.');
  const cadence=interval(plan.duration);
  const total=quoteMinor(plan,null);
  if (!dated(sub)) return {kind:'LEGACY_REVIEW',available:false,reason:'Existing purchased benefits require an explicit migration policy.',targetPlanId:plan.id};
  if(sub.planId===plan.id){if(sub.billingModel==='RECURRING')return {kind:'RENEWAL',available:false,reason:'Automatic renewal is already managed by your recurring agreement.',targetPlanId:plan.id,interval:cadence,amountMinor:total};return {kind:'RENEWAL',available:true,action:'RENEW',targetPlanId:plan.id,interval:cadence,amountMinor:total,priceMinor:total,creditMinor:0,currency:'USD',effectiveAt:sub.endDate,extendsFrom:sub.endDate};}
  if(sub.billingInterval!==cadence) return {kind:'INTERVAL_CHANGE',available:false,reason:'Changing billing frequency requires an approved transition policy.',targetPlanId:plan.id};
  // Price alone does not prove that one plan is an entitlement upgrade.
  // These are financial previews only; no transition can be executed through this function.
  const credit=unusedCreditMinor(sub,at);
  return {kind:'CHANGE_PREVIEW',available:false,targetPlanId:plan.id,interval:cadence,priceMinor:total,creditMinor:Math.min(credit,total),amountMinor:Math.max(0,total-credit),currency:'USD',requiresEntitlementReview:true};
}
function newTerms(plan, paidMinor, at=new Date()) {
  if (!Number.isInteger(paidMinor)||paidMinor<0||paidMinor>MAX_MINOR) throw error(400,'Invalid paid amount.');
  const startDate=asDate(at), billingInterval=interval(plan.duration);
  return {billingModel:PREPAID,billingInterval,billingPaidMinor:paidMinor,startDate,endDate:periodEnd(startDate,billingInterval),autoRenew:false};
}
function enabled() { return require('./featureFlags.service').prepaidEnabled(); }
const activeWhere = (at=new Date()) => ({status:'ACTIVE',OR:[{billingModel:null},{billingModel:{in:['PREPAID','RECURRING','MANUAL']},endDate:{gt:at}}]});
function assertEnabled() {if(!enabled())throw error(503,'Subscription changes are not enabled yet.');}
function comparePlans(current,target) {
  const limits=['maxProperties','maxPhotos','maxCalendarSyncs'];
  const features=['bookingManagement','personalWebsiteLink','socialMediaLinks','cityClassifiedListing','virtualTourLink','homepageFeaturedListing'];
  const rank={NONE:0,EMAIL:1,TICKET:2};
  let gain=false,loss=false;
  const compare=(a,b)=>{if(b>a)gain=true;if(b<a)loss=true;};
  for(const k of limits)compare(current[k]??Infinity,target[k]??Infinity);
  for(const k of features)compare(Number(!!current[k]),Number(!!target[k]));
  compare(rank[current.supportType]??0,rank[target.supportType]??0);
  return loss?'DOWNGRADE':gain?'UPGRADE':'CHANGE';
}
function executableQuote(sub, plan, at=new Date()) {
  if(!isCurrent(sub,at))throw error(409,'Your previous plan is no longer active. Choose a new plan.');
  if(!plan || plan.status!=='Active')throw error(404,'Plan is unavailable.');
  if(sub.planId===plan.id){if(sub.billingModel==='RECURRING')throw error(409,'Automatic renewal is already managed by your recurring agreement.');if(!dated(sub))throw error(409,'Historical plans require an explicit migration before renewal.');const priceMinor=quoteMinor(plan,null);return {kind:'RENEWAL',action:'RENEW',targetPlanId:plan.id,interval:interval(plan.duration),priceMinor,creditMinor:0,amountMinor:priceMinor,currency:'USD',effectiveAt:sub.endDate,extendsFrom:sub.endDate,requiresLegacyConsent:false};}
  const cadence=interval(plan.duration);
  const kind=comparePlans(sub.plan,plan);
  const priceMinor=quoteMinor(plan,null);
  const legacy=!dated(sub);
  if(!legacy && kind==='DOWNGRADE')return {kind,action:'SCHEDULE',targetPlanId:plan.id,interval:cadence,amountMinor:0,priceMinor,creditMinor:0,currency:'USD',effectiveAt:sub.endDate,requiresLegacyConsent:false};
  const creditMinor=legacy?0:Math.min(priceMinor,unusedCreditMinor(sub,at));
  return {kind,action:'REPLACE',targetPlanId:plan.id,interval:cadence,priceMinor,creditMinor,amountMinor:priceMinor-creditMinor,currency:'USD',requiresLegacyConsent:legacy};
}
function savedQuote(sub,plan,at=new Date()) {
  const q=executableQuote(sub,plan,at);
  return {...q,quoteId:require('node:crypto').randomUUID(),sourceSubscriptionId:sub.id,sourceEnd:sub.endDate.toISOString(),sourcePlanVersion:sub.plan.updatedAt.toISOString(),targetPlanVersion:plan.updatedAt.toISOString(),expiresAt:new Date(Math.min(at.getTime()+15*60000,dated(sub)?sub.endDate.getTime():Infinity)).toISOString(),...(q.effectiveAt?{effectiveAt:new Date(q.effectiveAt).toISOString()}:{})};
}
function confirmQuote(sub,plan,id,at=new Date()) {
  const q=sub.billingQuote;
  if(!q||typeof id!=='string'||q.quoteId!==id||q.sourceSubscriptionId!==sub.id||q.targetPlanId!==plan.id||q.sourceEnd!==sub.endDate.toISOString()||q.sourcePlanVersion!==sub.plan.updatedAt.toISOString()||q.targetPlanVersion!==plan.updatedAt.toISOString()||new Date(q.expiresAt)<=at||!isCurrent(sub,at))throw error(409,'Your quote expired or the plan changed. Review the latest price.');
  return q;
}
module.exports={LEGACY,PREPAID,dated,interval,periodEnd,isCurrent,unusedCreditMinor,previewChange,newTerms,enabled,activeWhere,assertEnabled,comparePlans,executableQuote,savedQuote,confirmQuote};
