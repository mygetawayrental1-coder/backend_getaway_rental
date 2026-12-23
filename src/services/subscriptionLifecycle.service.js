const prisma=require('../config/database');
const billing=require('./billingPeriod.service');
const {error}=require('./checkoutPolicy');
const lock=(id,fn)=>require('./checkoutEngine.service').locked(id,fn);
const include={plan:true,payment:true};
async function expireInTransaction(tx,userId,at=new Date()){
  // Never expire historical purchases or manual grants.
  const changed=await tx.userSubscription.updateMany({where:{userId,status:'ACTIVE',billingModel:{in:['PREPAID','RECURRING']},endDate:{lte:at}},data:{status:'EXPIRED',billingEndedReason:'PERIOD_ENDED'}});
  if(changed.count && !(await tx.userSubscription.findFirst({where:{userId,...billing.activeWhere(at)}})))await tx.user.updateMany({where:{id:userId,role:'OWNER'},data:{role:'END_USER'}});
  return changed.count;
}
async function expiryReminders(at=new Date()){
  const rows=await prisma.userSubscription.findMany({where:{status:'ACTIVE',billingModel:{in:['PREPAID','RECURRING']},endDate:{gt:at,lte:new Date(at.getTime()+7*86400000)},billingReminderAt:null},select:{id:true,userId:true},orderBy:{endDate:'asc'},take:100});
  for(const row of rows)await lock(row.userId,async tx=>{
    const fresh=await tx.userSubscription.findUnique({where:{id:row.id}});
    if(!fresh||fresh.status!=='ACTIVE'||fresh.billingReminderAt||fresh.endDate<=at||fresh.endDate>new Date(at.getTime()+7*86400000))return;
    await tx.notification.create({data:{userId:row.userId,type:'subscription_expiring',title:'Subscription period ending soon',body:fresh.autoRenew?'Your current paid period is ending soon. Check automatic renewal status.':'Your current paid period is ending soon. Review your renewal options.',data:JSON.stringify({subscriptionId:fresh.id,endDate:fresh.endDate.toISOString()})}});
    await tx.userSubscription.update({where:{id:fresh.id},data:{billingReminderAt:at}});
  });
}
async function expireDue(at=new Date()){
  const rows=await prisma.userSubscription.findMany({where:{status:'ACTIVE',billingModel:{in:['PREPAID','RECURRING']},endDate:{lte:at}},select:{userId:true},orderBy:{endDate:'asc'},take:100});
  for(const row of rows)await lock(row.userId,tx=>expireInTransaction(tx,row.userId,at));
  return rows.length;
}
async function guard(tx,userId,sourceId){
  const user=await tx.user.findUnique({where:{id:userId}});
  if(!user?.isActive || user.role==='ADMIN')throw error(403,'Active customer required.');
  const current=await tx.userSubscription.findFirst({where:{userId,...billing.activeWhere()},include});
  if(!current || current.id!==sourceId)throw error(409,'Your subscription changed. Refresh and try again.');
  await require('./recurringBilling.service').assertNoBlockingAgreement(tx,userId);
  if(await tx.userSubscription.findFirst({where:{userId,OR:[{status:'PENDING'},{checkoutReviewReason:{not:null}}]}}))throw error(409,'Resolve your pending checkout before changing your subscription.');
  return current;
}
async function schedule(userId,{sourceSubscriptionId,planId,quoteId}={}){
  billing.assertEnabled();
  return lock(userId,async tx=>{
    const current=await guard(tx,userId,sourceSubscriptionId);
    const plan=await tx.subscriptionPlan.findUnique({where:{id:typeof planId==='string'?planId:''}});
    if(!plan||plan.status!=='Active')throw error(404,'Plan unavailable.');
    const q=billing.confirmQuote(current,plan,quoteId);
    if(q.action!=='SCHEDULE')throw error(409,'This plan requires a payment review rather than a scheduled downgrade.');
    return tx.userSubscription.update({where:{id:current.id},data:{billingNextPlanId:plan.id,billingCancelAt:null,billingQuote:require('@prisma/client').Prisma.DbNull},include});
  });
}
async function cancel(userId,{sourceSubscriptionId,immediate=false,confirmImmediate=false}={}){
  billing.assertEnabled();
  return lock(userId,async tx=>{
    const current=await guard(tx,userId,sourceSubscriptionId);
    if(!['PREPAID','RECURRING'].includes(current.billingModel) && !immediate)throw error(400,'Historical plans have no paid period end. Confirm immediate cancellation explicitly.');
    if(immediate && confirmImmediate!==true)throw error(400,'Confirm immediate cancellation and loss of paid access.');
    if(!immediate)return tx.userSubscription.update({where:{id:current.id},data:{billingCancelAt:current.endDate,billingNextPlanId:null,billingQuote:require('@prisma/client').Prisma.DbNull},include});
    const closed=await tx.userSubscription.update({where:{id:current.id},data:{status:'CANCELLED',billingEndedReason:'CUSTOMER_CANCELLED',billingCancelAt:null,billingNextPlanId:null,billingQuote:require('@prisma/client').Prisma.DbNull},include});
    await tx.user.updateMany({where:{id:userId,role:'OWNER'},data:{role:'END_USER'}});
    return closed;
  });
}
async function clearSchedule(userId,{sourceSubscriptionId}={}){
  billing.assertEnabled();
  return lock(userId,async tx=>{
    const current=await guard(tx,userId,sourceSubscriptionId);
    return tx.userSubscription.update({where:{id:current.id},data:{billingCancelAt:null,billingNextPlanId:null,billingQuote:require('@prisma/client').Prisma.DbNull},include});
  });
}
async function overview(userId){
  const current=await prisma.userSubscription.findFirst({where:{userId,...billing.activeWhere()},include});
  const latest=await prisma.userSubscription.findFirst({where:{userId,status:{in:['EXPIRED','CANCELLED']}},orderBy:{updatedAt:'desc'},include});
  const nextPlanId=current?.billingNextPlanId||(!current?latest?.billingNextPlanId:null);
  const next=nextPlanId?await prisma.subscriptionPlan.findFirst({where:{id:nextPlanId,status:'Active'}}):null;
  const due=!!current && current.billingModel==='PREPAID' && !current.billingCancelAt && current.endDate.getTime()-Date.now()<=7*86400000;
  const recurring=require('./recurringBilling.service');
  const agreement=await recurring.currentAgreement(userId);
  const unresolved=await prisma.userSubscription.findFirst({where:{userId,OR:[{status:'PENDING'},{checkoutReviewReason:{not:null}}]},select:{id:true}});
  return {enabled:billing.enabled(),hasUnresolvedCheckout:!!unresolved,current,renewalDue:due,scheduledPlan:next,renewalMode:agreement?'PAYPAL_RECURRING':'MANUAL_PREPAID',canAutoRenew:recurring.enabled(),recurringPlanIds:await recurring.availablePlanIds(),agreement:recurring.publicAgreement(agreement),latestExpired:current?null:latest};
}
let running=false;
function startExpiryWorker(){
  if(process.env.NODE_ENV==='test')return;
  const tick=async()=>{if(running)return;running=true;try{await expireDue();await expiryReminders();}catch(e){console.warn('[billing-expiry]',e.code||e.name);}finally{running=false;}};
  const timer=setInterval(tick,60000);timer.unref();void tick();
}
module.exports={expiryReminders,expireInTransaction,expireDue,schedule,cancel,clearSchedule,overview,startExpiryWorker};
