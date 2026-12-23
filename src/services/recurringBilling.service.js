const prisma=require('../config/database');
const {randomUUID}=require('node:crypto');
const billing=require('./billingPeriod.service');
const provider=require('./paypalSubscriptions.service');
const {getPayPalMode,getWebsiteBaseUrl,isPayPalConfigured}=require('../config/paypal');
const {error,minor,quoteMinor,requestId,approvalUrl}=require('./checkoutPolicy');
const lock=(id,fn)=>require('./checkoutEngine.service').locked(id,fn);
const terminal=['CANCELLED','EXPIRED'];
const DAY=86400000;
const openWhere={OR:[{status:{notIn:terminal}},{reviewReason:{not:null}}]};
const enabled=()=>billing.enabled()&&require('./featureFlags.service').recurringEnabled()&&isPayPalConfigured();
async function assertNoBlockingAgreement(tx,userId){
  if(await tx.recurringAgreement.findFirst({where:{userId,...openWhere},select:{id:true}}))
    throw error(409,'Resolve or cancel automatic renewal before starting another purchase or changing plans.');
}
function publicAgreement(a){
  return a?{id:a.id,planId:a.planId,status:a.status,providerStatus:a.providerStatus,amountMinor:a.amountMinor,currency:'USD',interval:a.interval,paymentFailed:a.reviewReason==='PAYMENT_FAILED',payment_failed:a.reviewReason==='PAYMENT_FAILED',reviewRequired:!!a.reviewReason&&a.reviewReason!=='PAYMENT_FAILED',cancelRequested:!!a.cancelRequestedAt,hasProviderReference:!!a.providerId,approvalUrl:a.status==='APPROVAL_PENDING'&&!a.cancelRequestedAt?a.approvalUrl:null}:null;
}
async function currentAgreement(userId){
  return prisma.recurringAgreement.findFirst({where:{userId,...openWhere},orderBy:{createdAt:'desc'}});
}
function mapping(planId){
  let map;
  try{map=JSON.parse(process.env.PAYPAL_RECURRING_PLAN_MAP||'{}');}catch{throw error(503,'Recurring billing mapping is invalid.');}
  const v=map?.[getPayPalMode()]?.[planId];
  if(typeof v!=='string'||!/^P-[A-Z0-9]+$/.test(v))throw error(409,'Automatic renewal is unavailable for this plan.');
  return v;
}
async function availablePlanIds(){
  if(!enabled())return [];
  const plans=await prisma.subscriptionPlan.findMany({where:{status:'Active'}});
  return plans.filter(p=>{try{mapping(p.id);billing.interval(p.duration);return quoteMinor(p,null)>0;}catch{return false;}}).map(p=>p.id);
}
async function start(userId,{planId,expectedAmountMinor,consent}={}){
  if(!enabled())throw error(503,'Automatic renewal is not enabled.');
  if(consent!==true||typeof planId!=='string'||!Number.isInteger(expectedAmountMinor)||expectedAmountMinor<=0)throw error(400,'Confirm the recurring price and automatic renewal consent.');
  const user=await prisma.user.findUnique({where:{id:userId}});
  if(!user?.isActive||user.role==='ADMIN')throw error(403,'Active customer required.');
  const existing=await currentAgreement(userId);
  if(existing){
    if(existing.planId!==planId||existing.amountMinor!==expectedAmountMinor||existing.cancelRequestedAt)throw error(409,'Resolve the existing recurring agreement first.');
    return publicAgreement(await resume(existing));
  }
  const plan=await prisma.subscriptionPlan.findUnique({where:{id:planId}});
  if(!plan||plan.status!=='Active'||quoteMinor(plan,null)!==expectedAmountMinor)throw error(409,'Refresh the plan and confirm its current price.');
  const providerPlanId=mapping(planId),interval=billing.interval(plan.duration);
  await provider.validatePlan(await provider.plan(providerPlanId),{providerPlanId,interval,amountMinor:expectedAmountMinor});
  const agreement=await lock(userId,async tx=>{
    const u=await tx.user.findUnique({where:{id:userId}});
    if(!u?.isActive||u.role==='ADMIN')throw error(403,'Active customer required.');
    const prior=await tx.recurringAgreement.findFirst({where:{userId,...openWhere}});
    if(prior){if(prior.planId!==planId||prior.amountMinor!==expectedAmountMinor||prior.cancelRequestedAt)throw error(409,'Resolve the existing recurring agreement.');return prior;}
    await require('./subscriptionLifecycle.service').expireInTransaction(tx,userId);
    if(await tx.userSubscription.findFirst({where:{userId,OR:[{status:'ACTIVE'},{status:'PENDING'},{checkoutReviewReason:{not:null}}]}}))throw error(409,'Your current subscription or checkout must be resolved first.');
    const fresh=await tx.subscriptionPlan.findUnique({where:{id:planId}});
    if(!fresh||fresh.status!=='Active'||fresh.updatedAt.getTime()!==plan.updatedAt.getTime())throw error(409,'Plan changed. Review pricing.');
    const id=randomUUID(),at=new Date(),origin=getWebsiteBaseUrl();
    const body={plan_id:providerPlanId,quantity:'1',custom_id:id,application_context:{brand_name:'MyGetawayRental',user_action:'SUBSCRIBE_NOW',shipping_preference:'NO_SHIPPING',return_url:origin+'/pricing?recurring=success&agreement='+id,cancel_url:origin+'/pricing?recurring=cancelled&agreement='+id}};
    return tx.recurringAgreement.create({data:{id,userId,planId,providerPlanId,mode:getPayPalMode(),amountMinor:expectedAmountMinor,interval,requestId:requestId('recurring',id),requestBody:body,consentAt:at,scanFrom:new Date(at.getTime()-60000)}});
  });
  return publicAgreement(await resume(agreement));
}
function checkMode(a){if(a.mode!==getPayPalMode())throw error(409,'Agreement belongs to another PayPal environment.');}
async function bindCandidate(a){
  checkMode(a);
  if(a.providerId)return a;
  // Retry only the original idempotent create, within its conservative retention window.
  // This never authorizes a payment: the buyer still has to approve the agreement.
  if(!['CREATING','CANCEL_REQUESTED'].includes(a.status)||Date.now()-a.createdAt.getTime()>5*3600000){
    await prisma.recurringAgreement.updateMany({where:{id:a.id,providerId:null},data:{reviewReason:'CREATE_OUTCOME_UNKNOWN',nextCheckAt:new Date(Date.now()+DAY)}});
    throw error(409,'The previous subscription agreement requires reconciliation. Contact support before approving another agreement.');
  }
  const created=await provider.create(a.requestBody,a.requestId);
  if(typeof created?.id!=='string'||!/^I-[A-Za-z0-9-]{1,100}$/.test(created.id))throw error(503,'PayPal agreement reference unavailable.');
  // Save the candidate before a second network request. It is not exposed for approval
  // until the authoritative details endpoint confirms the local agreement identity.
  return lock(a.userId,async tx=>{
    const fresh=await tx.recurringAgreement.findUnique({where:{id:a.id}});
    if(!fresh||fresh.requestId!==a.requestId||(fresh.providerId&&fresh.providerId!==created.id)||terminal.includes(fresh.status))throw error(409,'Recurring agreement changed. Contact support.');
    if(fresh.providerId)return fresh;
    return tx.recurringAgreement.update({where:{id:a.id},data:{providerId:created.id,approvalUrl:approvalUrl(created)||null}});
  });
}
async function resume(a){
  const bound=await bindCandidate(a);
  return reconcile(bound.providerId,{expectedAgreementId:bound.id});
}
async function findBound(remote){
  const a=await prisma.recurringAgreement.findUnique({where:{id:typeof remote.custom_id==='string'?remote.custom_id:''}});
  if(!a)throw error(404,'Recurring agreement not found.');
  checkMode(a);provider.validateAgreement(remote,a);
  return a;
}
function saleShape(s,a){
  const at=new Date(s.time),gross=s.amount_with_breakdown?.gross_amount;
  if(typeof s.id!=='string'||!s.id||!['COMPLETED','DECLINED','FAILED','PENDING','REFUNDED','REVERSED','PARTIALLY_REFUNDED'].includes(s.status)||!Number.isFinite(at.getTime())||at.getTime()<a.consentAt.getTime()-DAY||at.getTime()>Date.now()+5*60000||gross?.currency_code!=='USD')throw error(409,'Recurring sale requires review.');
  return {id:s.id,paidAt:at,amountMinor:minor(gross.value),status:s.status,agreementId:a.id};
}
async function applySales(tx,a,remote,sales){
  let review=['CREATE_OUTCOME_UNKNOWN','RECURRING_PAYMENT_PENDING','PAYMENT_FAILED'].includes(a.reviewReason)?null:a.reviewReason;
  for(const s of sales.sort((x,y)=>new Date(x.time)-new Date(y.time)||String(x.id).localeCompare(String(y.id)))){
    const data=saleShape(s,a);
    const prior=await tx.recurringSale.findUnique({where:{id:data.id}});
    if(prior&&(prior.agreementId!==a.id||prior.amountMinor!==data.amountMinor||prior.paidAt.getTime()!==data.paidAt.getTime())){review='TRANSACTION_ID_CONFLICT';continue;}
    if(prior&&['REFUNDED','REVERSED','PARTIALLY_REFUNDED'].includes(prior.status)&&data.status==='COMPLETED')continue;
    if(prior&&['REFUNDED','REVERSED'].includes(prior.status)&&!['REFUNDED','REVERSED'].includes(data.status))continue;
    if(prior?.status==='COMPLETED'&&['PENDING','FAILED','DECLINED'].includes(data.status))continue;
    await tx.recurringSale.upsert({where:{id:data.id},create:data,update:{status:data.status,...(prior&&prior.status!==data.status?{reviewedStatus:null}:{})}});
    const term=await tx.userSubscription.findUnique({where:{recurringSaleId:data.id}});
    if(['REFUNDED','REVERSED','PARTIALLY_REFUNDED'].includes(data.status)){
      if(prior?.reviewedStatus===data.status&&prior.status===data.status)continue;
      if(!review||review==='RECURRING_PAYMENT_REVERSED')review='RECURRING_PAYMENT_REVERSED';
      if(term&&['REFUNDED','REVERSED'].includes(data.status)&&term.status==='ACTIVE')await tx.userSubscription.update({where:{id:term.id},data:{status:'CANCELLED',billingEndedReason:'RECURRING_PAYMENT_REVERSED',autoRenew:false}});
      continue;
    }
    if(['FAILED','DECLINED'].includes(data.status)){if(!review)review='PAYMENT_FAILED';continue;}
    if(data.status==='COMPLETED'&&review==='PAYMENT_FAILED')review=null;
    if(data.status!=='COMPLETED'||term||prior?.retainedMinor===0)continue;
    if(data.amountMinor!==a.amountMinor){review='RECURRING_AMOUNT_MISMATCH';continue;}
    if(review)continue;
    const user=await tx.user.findUnique({where:{id:a.userId}});
    const latest=await tx.userSubscription.findFirst({where:{recurringAgreementId:a.id},orderBy:{endDate:'desc'}});
    const other=await tx.userSubscription.findFirst({where:{userId:a.userId,status:'ACTIVE'}});
    if(!user?.isActive||user.role==='ADMIN'||other&&other.recurringAgreementId!==a.id||
       await tx.userSubscription.findFirst({where:{userId:a.userId,status:'PENDING'}})){review='RECURRING_ENTITLEMENT_CONFLICT';continue;}
    if(latest&&data.paidAt.getTime()<latest.endDate.getTime()-2*DAY){review='RECURRING_OVERLAPPING_PAYMENT';continue;}
    if(a.providerTerminalAt&&data.paidAt>a.providerTerminalAt){review='SALE_AFTER_CONFIRMED_CANCELLATION';continue;}
    const start=latest&&latest.endDate>data.paidAt?latest.endDate:data.paidAt;
    const end=billing.periodEnd(start,a.interval);
    if(other)await tx.userSubscription.update({where:{id:other.id},data:{status:'EXPIRED',billingEndedReason:'RENEWED',autoRenew:false}});
    const active=end>new Date();
    await tx.userSubscription.create({data:{userId:a.userId,planId:a.planId,status:active?'ACTIVE':'EXPIRED',startDate:start,endDate:end,billingModel:'RECURRING',billingInterval:a.interval,billingPaidMinor:data.amountMinor,recurringAgreementId:a.id,recurringSaleId:data.id,autoRenew:active&&!a.cancelRequestedAt&&remote.status==='ACTIVE'}});
  }
  const active=await tx.userSubscription.findFirst({where:{userId:a.userId,...billing.activeWhere()}});
  await tx.user.updateMany({where:{id:a.userId,role:{in:['OWNER','END_USER']}},data:{role:active?'OWNER':'END_USER'}});
  await require('./propertyEntitlements.service').reconcileListingLimit(tx,a.userId).catch(()=>null);
  return review;
}
async function reconcile(providerId,{saleId,expectedAgreementId}={}){
  if(typeof providerId!=='string'||!providerId)throw error(400,'Recurring agreement reference required.');
  const remote=await provider.get(providerId);
  if(remote.id!==providerId)throw error(409,'PayPal agreement mismatch.');
  const a=await findBound(remote),now=new Date();
  if(expectedAgreementId&&a.id!==expectedAgreementId)throw error(409,'Recurring agreement identity requires review.');
  // Bounded, overlapping transaction scans. Do not move the cursor when a request fails.
  const knownSale=saleId?await prisma.recurringSale.findFirst({where:{id:saleId,agreementId:a.id}}):null;
  const historical=!!knownSale&&knownSale.paidAt.getTime()<a.scanFrom.getTime()-DAY;
  const from=historical?new Date(knownSale.paidAt.getTime()-DAY):new Date(Math.max(a.consentAt.getTime()-DAY,a.scanFrom.getTime()-DAY));
  const to=new Date(Math.min(now.getTime(),from.getTime()+28*DAY));
  const result=await provider.transactions(providerId,from,to);
  if(!Array.isArray(result.transactions)||result.links?.some(x=>x.rel==='next'))throw error(503,'Incomplete recurring transaction history.');
  return lock(a.userId,async tx=>{
    const fresh=await tx.recurringAgreement.findUnique({where:{id:a.id}});
    provider.validateAgreement(remote,fresh);
    if(!historical&&fresh.scanFrom>a.scanFrom)return fresh; // another scan won the lock
    let review=await applySales(tx,fresh,remote,result.transactions);
    const unresolvedSale=await tx.recurringSale.findFirst({where:{agreementId:a.id,status:'PENDING'}});
    if(unresolvedSale&&terminal.includes(remote.status)&&!review)review='RECURRING_PAYMENT_PENDING';
    const providerTerminal=terminal.includes(remote.status);
    const terminalAt=fresh.providerTerminalAt||(providerTerminal?now:null);
    const caughtUp=historical?fresh.scanFrom.getTime()>=now.getTime()-DAY:to>=now;
    const status=terminal.includes(fresh.status)?fresh.status:providerTerminal?(caughtUp&&!unresolvedSale?remote.status:'CANCEL_REQUESTED'):fresh.cancelRequestedAt?'CANCEL_REQUESTED':['APPROVAL_PENDING','APPROVED','ACTIVE','SUSPENDED'].includes(remote.status)?remote.status:'REVIEW';
    const autoRenew=status==='ACTIVE'&&!review;
    await tx.userSubscription.updateMany({where:{recurringAgreementId:a.id,status:'ACTIVE'},data:{autoRenew}});
    if(providerTerminal) {
      const current=await tx.userSubscription.findFirst({where:{recurringAgreementId:a.id,status:'ACTIVE'}});
      if(current)await tx.userSubscription.update({where:{id:current.id},data:{billingCancelAt:current.endDate}});
    }
    return tx.recurringAgreement.update({where:{id:a.id},data:{providerId,status,providerStatus:remote.status,providerTerminalAt:terminalAt,approvalUrl:status==='APPROVAL_PENDING'?approvalUrl(remote)||fresh.approvalUrl:null,reviewReason:review,scanFrom:historical?fresh.scanFrom:to,nextCheckAt:new Date(Date.now()+(terminal.includes(status)?DAY:5*60000))}});
  });
}
async function verify(userId,id){
  const a=await prisma.recurringAgreement.findFirst({where:{id,userId}});
  if(!a)throw error(404,'Recurring agreement not found.');
  return publicAgreement(await resume(a));
}
async function cancel(userId,id){
  let a=await lock(userId,async tx=>{
    const row=await tx.recurringAgreement.findFirst({where:{id,userId}});
    if(!row)throw error(404,'Recurring agreement not found.');
    checkMode(row);
    if(terminal.includes(row.status))return row;
    return tx.recurringAgreement.update({where:{id},data:{cancelRequestedAt:row.cancelRequestedAt||new Date(),status:'CANCEL_REQUESTED'}});
  });
  if(terminal.includes(a.status))return publicAgreement(a);
  a=await bindCandidate(a);
  const remote=await provider.get(a.providerId);provider.validateAgreement(remote,a);
  if(!terminal.includes(remote.status))await provider.cancel(a.providerId);
  a=await reconcile(a.providerId,{expectedAgreementId:a.id});
  return publicAgreement(a);
}
let running=false;
async function recoverRecurring(){
  if(running||!isPayPalConfigured())return;running=true;
  try{
    const rows=await prisma.recurringAgreement.findMany({where:{mode:getPayPalMode(),nextCheckAt:{lte:new Date()},AND:[{OR:[{providerId:{not:null}},{createdAt:{gte:new Date(Date.now()-5*3600000)},status:{in:['CREATING','CANCEL_REQUESTED']}}]},{OR:[{status:{notIn:terminal}},{reviewReason:{not:null}},{providerTerminalAt:{gte:new Date(Date.now()-30*DAY)}}]}]},take:20,orderBy:{nextCheckAt:'asc'}});
    for(const a of rows){
      const claim=await prisma.recurringAgreement.updateMany({where:{id:a.id,nextCheckAt:a.nextCheckAt},data:{nextCheckAt:new Date(Date.now()+5*60000)}});
      if(!claim.count)continue;
      try{if(a.cancelRequestedAt&&!terminal.includes(a.status))await cancel(a.userId,a.id);else await resume(a);}
      catch(e){console.warn('[recurring-recovery]',e.code||e.status||e.name);}
    }
  }finally{running=false;}
}
function startRecovery(){
  if(process.env.NODE_ENV==='test'||!isPayPalConfigured())return;
  const tick=()=>void recoverRecurring().catch(e=>console.warn('[recurring-recovery]',e.code||e.name));
  const timer=setInterval(tick,60000);timer.unref();tick();
}
function isRecurringEvent(type){return ['PAYMENT.SALE.COMPLETED','PAYMENT.SALE.REFUNDED','PAYMENT.SALE.REVERSED','BILLING.SUBSCRIPTION.CREATED','BILLING.SUBSCRIPTION.ACTIVATED','BILLING.SUBSCRIPTION.UPDATED','BILLING.SUBSCRIPTION.EXPIRED','BILLING.SUBSCRIPTION.CANCELLED','BILLING.SUBSCRIPTION.SUSPENDED','BILLING.SUBSCRIPTION.PAYMENT.FAILED'].includes(type);}
async function reconcileEvent(providerId,saleId,eventType){
  const agreement=await reconcile(providerId,{saleId});
  if(saleId&&eventType?.startsWith('PAYMENT.SALE.')){
    const sale=await prisma.recurringSale.findFirst({where:{id:saleId,agreementId:agreement.id}});
    const accepted=eventType==='PAYMENT.SALE.COMPLETED'?['COMPLETED','REFUNDED','REVERSED','PARTIALLY_REFUNDED']:['REFUNDED','REVERSED','PARTIALLY_REFUNDED'];
    if(!sale||!accepted.includes(sale.status))throw error(503,'Provider transaction history has not caught up with this event.');
  }
  return agreement;
}
module.exports={availablePlanIds,reconcileEvent,enabled,assertNoBlockingAgreement,currentAgreement,publicAgreement,start,verify,cancel,reconcile,recoverRecurring,startRecovery,isRecurringEvent};
