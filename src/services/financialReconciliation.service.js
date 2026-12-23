const prisma=require('../config/database');
const engine=require('./checkoutEngine.service');
const orders=require('./paypalOrders.service');
const recurringProvider=require('./paypalSubscriptions.service');
const billing=require('./billingPeriod.service');
const {getPayPalMode}=require('../config/paypal');
const {error,minor,checkOrder}=require('./checkoutPolicy');
const {Prisma}=require('@prisma/client');
const checkoutReasons=['PAYMENT_PARTIALLY_REFUNDED','PAYMENT_REVERSAL_REVIEW','REFUNDED_REPLACEMENT_CREDIT','PAYMENT_DISPUTE_REVIEW','CAPTURE_PARTIALLY_REFUNDED','CAPTURE_REFUNDED'];
const agreementReasons=['RECURRING_PAYMENT_REVERSED','PAYMENT_DISPUTE_REVIEW'];
const losses=['REFUNDED','REVERSED','PARTIALLY_REFUNDED'];
const terminals=['CANCELLED','EXPIRED'];
const mode=()=>getPayPalMode();
const knownMode=v=>!v||v===mode();
const disputeType=t=>t.startsWith('CUSTOMER.DISPUTE.');
const targetOf=(kind,id)=>kind+':'+id;
async function eventRows(target,db=prisma){
  return db.payPalWebhookEvent.findMany({where:{mode:mode(),reviewTargets:{has:target}},orderBy:{createdAt:'asc'}});
}
async function pendingEvents(target,db=prisma){
  const [events,audits]=await Promise.all([eventRows(target,db),db.paymentReconciliation.findMany({where:{target,mode:mode()},select:{eventIds:true}})]);
  const done=new Set(audits.flatMap(a=>a.eventIds));
  return events.filter(e=>!done.has(e.id));
}
async function assertAdmin(adminId,db=prisma){
  const admin=await db.user.findUnique({where:{id:adminId},select:{role:true,isActive:true}});
  if(admin?.role!=='ADMIN'||!admin.isActive)throw error(403,'Administrator access required.');
}
function validateInput(body){
  if(body?.confirmedMerchantHistory!==true||typeof body.note!=='string'||body.note.trim().length<20||body.note.length>1000||!Number.isInteger(body.retainedMinor)||body.retainedMinor<0||typeof body.expectedReason!=='string')
    throw error(400,'Confirm merchant history, the retained USD amount in cents, and a reconciliation note (20–1000 characters).');
}
async function verifyDisputes(events,capture){
  const refs=[...new Set(events.filter(e=>disputeType(e.eventType)).map(e=>e.orderId))];
  for(const ref of refs){
    if(!ref.startsWith('dispute:')||!/^dispute:[A-Za-z0-9_-]{1,150}$/.test(ref))throw error(409,'Dispute reference unavailable.');
    const id=ref.slice(8);
    const remote=await orders.call('/v1/customer/disputes/'+encodeURIComponent(id));
    if(remote?.dispute_id!==id||remote.status!=='RESOLVED'||!remote.disputed_transactions?.some(t=>t.seller_transaction_id===capture))
      throw error(409,'Every linked dispute must be resolved by PayPal and match this transaction before reconciliation.');
  }
  return refs.length;
}
function checkRetained(body,gross,prior,status,{reversal=false,disputes=0}={}){
  const amount=body.retainedMinor;
  if(amount>gross||amount>prior)throw error(400,'Retained amount cannot exceed the original or previously reconciled funds.');
  if(status==='REFUNDED'&&amount!==0)throw error(409,'PayPal reports a full refund; retained amount must be zero.');
  if(status==='PARTIALLY_REFUNDED'&&!(amount>0&&amount<gross)&&!(amount===0&&(reversal||disputes)))throw error(409,'PayPal reports a partial refund; reconcile the actual retained amount.');
  if(status==='COMPLETED'&&!reversal&&!disputes)throw error(409,'Provider has not confirmed a financial exception.');
  if(status==='REVERSED'&&amount!==0)throw error(409,'PayPal reports a reversal; retained amount must be zero.');
  if(!['COMPLETED',...losses].includes(status))throw error(409,'Provider financial state is not final.');
}
// Reduce only future upgrade credit. Existing paid access is preserved for a partial loss.
// Follow any already-used credit into descendants, never create or collect a new charge.
async function adjustCredit(tx,term,loss){
  if(!term||loss<=0)return [];
  const changed=[],seen=new Set(),queue=[{term,loss,inherited:false}];
  while(queue.length){
    const {term:t,loss:n,inherited}=queue.shift();
    if(seen.has(t.id))throw error(409,'Billing credit chain requires review.');
    seen.add(t.id);
    const data={billingQuote:Prisma.DbNull};
    if(inherited)data.billingCreditLossMinor=(t.billingCreditLossMinor||0)+n;
    if(t.billingPaidMinor!=null)data.billingPaidMinor=Math.max(0,t.billingPaidMinor-n);
    await tx.userSubscription.update({where:{id:t.id},data});
    changed.push({id:t.id,before:t.billingPaidMinor,after:data.billingPaidMinor??t.billingPaidMinor,creditImpairment:inherited?n:0,quoteInvalidated:inherited&&t.status==='PENDING'});
    const children=await tx.userSubscription.findMany({where:{userId:t.userId,billingReplacesId:t.id,billingCreditMinor:{gt:0}}});
    for(const child of children){
      const remaining=Math.max(0,child.billingCreditMinor-(child.billingCreditLossMinor||0));
      const impaired=Math.min(n,remaining);
      if(impaired>0)queue.push({term:child,loss:impaired,inherited:true});
    }
  }
  return changed;
}
async function updateRole(tx,userId){
  const current=await tx.userSubscription.findFirst({where:{userId,...billing.activeWhere()}});
  await tx.user.updateMany({where:{id:userId,role:{in:['OWNER','END_USER']}},data:{role:current?'OWNER':'END_USER'}});
}
async function sameEvents(tx,target,events){
  const latest=await pendingEvents(target,tx);
  if(JSON.stringify(latest.map(e=>e.id).sort())!==JSON.stringify(events.map(e=>e.id).sort()))throw error(409,'New provider events arrived. Refresh the review before confirming.');
}
async function record(tx,values,events){
  const result=await tx.paymentReconciliation.create({data:{...values,mode:mode(),eventIds:events.map(e=>e.id)}});
  // The inbox worker alone acknowledges a dispute after rechecking every provider transaction.
  return result;
}
async function resolveCheckout(adminId,id,body){
  const sub=await prisma.userSubscription.findUnique({where:{id},include:{payment:true}});
  if(!sub?.payment||!checkoutReasons.includes(sub.checkoutReviewReason)||body.expectedReason!==sub.checkoutReviewReason||!knownMode(sub.checkoutMode))throw error(409,'This checkout is not eligible for this financial resolution.');
  const pay=sub.payment,target=targetOf('checkout',id);
  const remoteOrder=await orders.get(pay.paypalOrderId);
  const state=checkOrder(remoteOrder,sub,pay),capture=state.capture;
  if(!capture||!capture.id||(pay.paypalPaymentId&&pay.paypalPaymentId!==capture.id))throw error(409,'Capture identity requires review.');
  const events=await pendingEvents(target);
  const disputes=await verifyDisputes(events,capture.id);
  if(sub.checkoutReviewReason==='PAYMENT_DISPUTE_REVIEW'&&!disputes)throw error(409,'Dispute notification has not been linked to this checkout. Retry event recovery first.');
  const gross=minor(pay.amount),prior=pay.retainedMinor??(pay.status==='refunded'?0:gross);
  checkRetained(body,gross,prior,capture.status,{disputes,reversal:events.some(e=>e.eventType==='PAYMENT.CAPTURE.REVERSED')});
  // Provider-visible completed refunds are a lower bound on returned funds. A merchant
  // history check remains mandatory because order data need not contain all adjustments.
  const refunds=remoteOrder.purchase_units[0].payments?.refunds||[];
  let knownRefunded=0;
  const refundIds=new Set();
  for(const refund of refunds){
    if(refund.status==='PENDING')throw error(409,'A refund is still pending in PayPal. Confirm settlement first.');
    if(refund.status!=='COMPLETED')continue;
    if(!refund.id||refundIds.has(refund.id)||refund.amount?.currency_code!==pay.currency)throw error(409,'Refund records require review.');
    refundIds.add(refund.id);knownRefunded+=minor(refund.amount.value);
  }
  if(knownRefunded>gross||body.retainedMinor>gross-knownRefunded)throw error(409,'Retained amount conflicts with provider-confirmed refunds.');
  if(sub.status==='PENDING'&&body.retainedMinor>0)throw error(409,'The payment never activated a term. Resolve the remaining payment in PayPal before closing this checkout.');
  return engine.locked(sub.userId,async tx=>{
    await assertAdmin(adminId,tx);
    const fresh=await tx.userSubscription.findUnique({where:{id},include:{payment:true}});
    if(!fresh||fresh.checkoutReviewReason!==sub.checkoutReviewReason||fresh.updatedAt.getTime()!==sub.updatedAt.getTime()||fresh.payment?.updatedAt.getTime()!==pay.updatedAt.getTime())throw error(409,'Checkout changed. Refresh the review.');
    await sameEvents(tx,target,events);
    const loss=prior-body.retainedMinor;
    // Full automatic refund may have already zeroed retained funds but left carried credit unadjusted.
    const previous=await tx.paymentReconciliation.findMany({where:{target,mode:mode()},select:{creditLossMinor:true}});
    const previouslyAdjusted=previous.reduce((n,x)=>n+x.creditLossMinor,0);
    const creditLoss=Math.max(loss,gross-body.retainedMinor-previouslyAdjusted);
    const adjustments=await adjustCredit(tx,fresh,creditLoss);
    if(fresh.checkoutCouponReserved&&fresh.couponId&&body.retainedMinor===0)await tx.coupon.updateMany({where:{id:fresh.couponId,usedCount:{gt:0}},data:{usedCount:{decrement:1}}});
    await tx.payment.update({where:{id:pay.id},data:{retainedMinor:body.retainedMinor,paypalPaymentId:capture.id,status:body.retainedMinor===0?(capture.status==='REFUNDED'?'refunded':'reversed'):'paid'}});
    await tx.userSubscription.update({where:{id},data:{checkoutReviewReason:null,checkoutNextCheckAt:null,checkoutResolvedAt:new Date(),checkoutResolution:'ADMIN_FINANCIAL_RECONCILIATION',checkoutResolvedBy:adminId,
      checkoutResolutionNote:body.note.trim(),...(body.retainedMinor===0?{checkoutCouponReserved:false,...(['ACTIVE','PENDING'].includes(fresh.status)?{status:'CANCELLED',billingEndedReason:'PAYMENT_RECONCILED',autoRenew:false}:{})}:{})}});
    await updateRole(tx,sub.userId);
    return record(tx,{target,userId:sub.userId,adminId,providerReference:capture.id,providerStatus:capture.status,previousRetainedMinor:prior,retainedMinor:body.retainedMinor,creditLossMinor:creditLoss,reason:sub.checkoutReviewReason,note:body.note.trim(),creditAdjustments:adjustments},events);
  });
}
async function resolveSale(adminId,id,body){
  const sale=await prisma.recurringSale.findUnique({where:{id},include:{agreement:true}});
  const a=sale?.agreement,target=targetOf('sale',id);
  if(!a||a.mode!==mode()||!agreementReasons.includes(a.reviewReason)||a.reviewReason!==body.expectedReason||!terminals.includes(a.status)||!a.providerId)throw error(409,'Stop automatic renewal and confirm the agreement is closed before resolving its financial exceptions.');
  const remote=await recurringProvider.get(a.providerId);
  recurringProvider.validateAgreement(remote,a);
  if(!terminals.includes(remote.status))throw error(409,'PayPal automatic renewal has not ended.');
  const from=new Date(sale.paidAt.getTime()-86400000),to=new Date(Math.min(Date.now(),sale.paidAt.getTime()+86400000));
  const history=await recurringProvider.transactions(a.providerId,from,to);
  if(!Array.isArray(history.transactions)||history.links?.some(x=>x.rel==='next'))throw error(503,'Provider transaction history is incomplete.');
  const item=history.transactions.find(s=>s.id===id),money=item?.amount_with_breakdown?.gross_amount;
  if(!item||money?.currency_code!=='USD'||minor(money.value)!==sale.amountMinor||item.status!==sale.status)throw error(409,'Recurring sale changed. Check provider status and retry.');
  const events=await pendingEvents(target),disputes=await verifyDisputes(events,id);
  if(!losses.includes(sale.status)&&!disputes)throw error(409,'No verified financial exception for this sale.');
  const prior=sale.retainedMinor??sale.amountMinor;
  checkRetained(body,sale.amountMinor,prior,sale.status,{disputes,reversal:sale.status==='REVERSED'});
  return engine.locked(a.userId,async tx=>{
    await assertAdmin(adminId,tx);
    const fresh=await tx.recurringSale.findUnique({where:{id},include:{agreement:true}});
    if(!fresh||fresh.status!==sale.status||fresh.retainedMinor!==sale.retainedMinor||fresh.reviewedStatus!==sale.reviewedStatus||fresh.agreement.reviewReason!==a.reviewReason||!terminals.includes(fresh.agreement.status))throw error(409,'Sale or agreement changed. Refresh the review.');
    await sameEvents(tx,target,events);
    const term=await tx.userSubscription.findUnique({where:{recurringSaleId:id}});
    if(!term&&body.retainedMinor>0)throw error(409,'No term was activated for this sale. Resolve the remaining funds in PayPal first.');
    const adjustments=await adjustCredit(tx,term,prior-body.retainedMinor);
    if(term&&body.retainedMinor===0&&['ACTIVE','PENDING'].includes(term.status))await tx.userSubscription.update({where:{id:term.id},data:{status:'CANCELLED',billingEndedReason:'PAYMENT_RECONCILED',autoRenew:false}});
    await tx.recurringSale.update({where:{id},data:{retainedMinor:body.retainedMinor,reviewedStatus:sale.status}});
    const result=await record(tx,{target,userId:a.userId,adminId,providerReference:id,providerStatus:sale.status,previousRetainedMinor:prior,retainedMinor:body.retainedMinor,creditLossMinor:prior-body.retainedMinor,reason:a.reviewReason,note:body.note.trim(),creditAdjustments:adjustments},events);
    const all=await tx.recurringSale.findMany({where:{agreementId:a.id}});
    let outstanding=false;
    for(const s of all)if((losses.includes(s.status)&&s.reviewedStatus!==s.status)||(await pendingEvents(targetOf('sale',s.id),tx)).some(e=>disputeType(e.eventType))){outstanding=true;break;}
    if(!outstanding)await tx.recurringAgreement.update({where:{id:a.id},data:{reviewReason:null}});
    await updateRole(tx,a.userId);
    return result;
  });
}
async function resolve(adminId,kind,id,body){
  await assertAdmin(adminId);
  validateInput(body);
  if(kind==='checkout')return resolveCheckout(adminId,id,body);
  if(kind==='sale')return resolveSale(adminId,id,body);
  throw error(400,'Unknown reconciliation target.');
}
async function list(adminId){
  await assertAdmin(adminId);
  const [subs,agreements,audit]=await Promise.all([
    prisma.userSubscription.findMany({where:{checkoutReviewReason:{in:checkoutReasons},payment:{isNot:null},OR:[{checkoutMode:null},{checkoutMode:mode()}]},include:{payment:true,plan:true},orderBy:{updatedAt:'asc'},take:100}),
    prisma.recurringAgreement.findMany({where:{mode:mode(),reviewReason:{in:agreementReasons}},include:{sales:true},orderBy:{updatedAt:'asc'},take:100}),
    prisma.paymentReconciliation.findMany({where:{mode:mode()},orderBy:{createdAt:'desc'},take:50})
  ]);
  const cases=[];
  for(const s of subs){const events=await pendingEvents(targetOf('checkout',s.id));cases.push({kind:'checkout',id:s.id,userId:s.userId,reason:s.checkoutReviewReason,reference:s.payment.paypalOrderId,amountMinor:minor(s.payment.amount),retainedMinor:s.payment.retainedMinor??(s.payment.status==='refunded'?0:minor(s.payment.amount)),status:s.status,events:events.map(e=>({id:e.id,type:e.eventType,reference:e.orderId}))});}
  for(const a of agreements)for(const s of a.sales){const events=await pendingEvents(targetOf('sale',s.id));if((losses.includes(s.status)&&s.reviewedStatus!==s.status)||events.some(e=>disputeType(e.eventType)))cases.push({kind:'sale',id:s.id,userId:a.userId,reason:a.reviewReason,reference:s.id,amountMinor:s.amountMinor,retainedMinor:s.retainedMinor??s.amountMinor,status:s.status,agreementStatus:a.status,events:events.map(e=>({id:e.id,type:e.eventType,reference:e.orderId}))});}
  return {cases,audit};
}
module.exports={resolve,list,pendingEvents,checkoutReasons,agreementReasons};
