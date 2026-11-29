const {call}=require('./paypalOrders.service');
const {error,minor}=require('./checkoutPolicy');
const id=v=>encodeURIComponent(v);
function validatePlan(plan,expected){
  const c=plan?.billing_cycles?.[0],pref=plan?.payment_preferences||{};
  const price=c?.pricing_scheme?.fixed_price;
  if(!plan||plan.id!==expected.providerPlanId||plan.status!=='ACTIVE'||plan.billing_cycles?.length!==1||
     c.tenure_type!=='REGULAR'||c.total_cycles!==0||c.frequency?.interval_unit!==expected.interval||c.frequency?.interval_count!==1||
     price?.currency_code!=='USD'||minor(price.value)!==expected.amountMinor||
     pref.auto_bill_outstanding!==false||pref.payment_failure_threshold!==1||
     (pref.setup_fee&&minor(pref.setup_fee.value)!==0)||Number(plan.taxes?.percentage||0)!==0)
    throw error(409,'PayPal recurring plan does not match the approved billing configuration.');
}
function validateAgreement(remote,local){
  if(!remote||typeof remote.id!=='string'||remote.custom_id!==local.id||remote.plan_id!==local.providerPlanId||
     (local.providerId&&remote.id!==local.providerId)||Number(remote.quantity||1)!==1||remote.plan_overridden===true)
    throw error(409,'PayPal recurring agreement identity requires review.');
}
module.exports={
 validatePlan,validateAgreement,
 plan:providerPlanId=>call('/v1/billing/plans/'+id(providerPlanId)),
 create:(body,key)=>call('/v1/billing/subscriptions','POST',body,key),
 get:providerId=>call('/v1/billing/subscriptions/'+id(providerId)),
 cancel:providerId=>call('/v1/billing/subscriptions/'+id(providerId)+'/cancel','POST',{reason:'Customer requested end of automatic renewal'}),
 transactions:(providerId,from,to)=>call('/v1/billing/subscriptions/'+id(providerId)+'/transactions?'+new URLSearchParams({start_time:from.toISOString(),end_time:to.toISOString()}))
};
