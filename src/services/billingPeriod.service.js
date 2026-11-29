const { error, quoteMinor } = require('./checkoutPolicy');

const LEGACY = 'LEGACY';
const PREPAID = 'PREPAID';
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
  return !!sub && sub.status==='ACTIVE' && (sub.billingModel!==PREPAID || asDate(sub.endDate)>asDate(at));
}
function unusedCreditMinor(sub, at=new Date()) {
  if (sub.billingModel!==PREPAID || !isCurrent(sub,at)) return 0;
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
  if (sub.billingModel!==PREPAID) return {kind:'LEGACY_REVIEW',available:false,reason:'Existing purchased benefits require an explicit migration policy.',targetPlanId:plan.id};
  if(sub.planId===plan.id) return {kind:'RENEWAL',available:false,reason:'Renewal purchase is not enabled yet.',targetPlanId:plan.id,interval:cadence,amountMinor:total};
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
module.exports={LEGACY,PREPAID,interval,periodEnd,isCurrent,unusedCreditMinor,previewChange,newTerms};
