const prisma=require('../config/database');
const engine=require('./checkoutEngine.service');
const provider=require('./paypalOrders.service');
const recurring=require('./recurringBilling.service');
const {getPayPalMode}=require('../config/paypal');
const {error}=require('./checkoutPolicy');
const events=new Set(['CHECKOUT.ORDER.APPROVED','PAYMENT.CAPTURE.COMPLETED','PAYMENT.CAPTURE.PENDING','PAYMENT.CAPTURE.DENIED','PAYMENT.CAPTURE.REFUNDED','PAYMENT.CAPTURE.REVERSED']);
const disputeEvent=t=>['CUSTOMER.DISPUTE.CREATED','CUSTOMER.DISPUTE.UPDATED','CUSTOMER.DISPUTE.RESOLVED'].includes(t);
const refundEvent=t=>['PAYMENT.CAPTURE.REFUNDED','PAYMENT.CAPTURE.REVERSED'].includes(t);
const safeId=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,150}$/.test(v)?v:null;
// Parse only the identifier from a provider link. Never request a URL supplied by an event.
function linkId(resource,kind){
  for(const item of resource?.links||[]){
    try{
      const u=new URL(item.href);
      if(u.protocol!=='https:'||u.username||u.password||u.port||!['api.paypal.com','api-m.paypal.com','api.sandbox.paypal.com','api-m.sandbox.paypal.com'].includes(u.hostname))continue;
      const prefix=kind==='order'?'/v2/checkout/orders/':'/v2/payments/captures/';
      if(u.pathname.startsWith(prefix)){const id=safeId(u.pathname.slice(prefix.length));if(id)return id;}
    }catch{}
  }
  return null;
}
async function reference(type,resource){
  if(disputeEvent(type))return {orderId:'dispute:'+(safeId(resource.dispute_id)||safeId(resource.id)||'unknown'),recurringSaleId:null};
  if(recurring.isRecurringEvent(type)){
    const saleId=type.startsWith('PAYMENT.SALE.')?safeId(type==='PAYMENT.SALE.COMPLETED'?resource.id:resource.sale_id||resource.id):null;
    return {orderId:safeId(type.startsWith('BILLING.SUBSCRIPTION.')?resource.id:resource.billing_agreement_id)||('unresolved:'+ (saleId||safeId(resource.id)||'unknown')),recurringSaleId:saleId};
  }
  const related=resource.supplementary_data?.related_ids||{};
  const order=safeId(related.order_id)||linkId(resource,'order')||(type==='CHECKOUT.ORDER.APPROVED'?safeId(resource.id):null);
  if(order)return {orderId:order,recurringSaleId:null};
  const capture=safeId(related.capture_id)||linkId(resource,'capture')||(!refundEvent(type)||type==='PAYMENT.CAPTURE.REVERSED'?safeId(resource.id):null);
  return {orderId:capture?'capture:'+capture:refundEvent(type)&&safeId(resource.id)?'refund:'+resource.id:'unresolved:'+(safeId(resource.id)||'unknown'),recurringSaleId:null};
}
async function resolveOrder(ref){
  if(!ref.includes(':'))return ref;
  let capture=ref.startsWith('capture:')?safeId(ref.slice(8)):null;
  if(ref.startsWith('refund:')){
    const refund=await provider.call('/v2/payments/refunds/'+encodeURIComponent(ref.slice(7)));
    capture=safeId(refund?.supplementary_data?.related_ids?.capture_id)||linkId(refund,'capture');
  }
  if(!capture)throw error(409,'Unresolved webhook reference.');
  const rows=await prisma.payment.findMany({where:{paypalPaymentId:capture,type:'subscription'},select:{paypalOrderId:true},take:2});
  if(rows.length===1)return rows[0].paypalOrderId;
  if(rows.length>1)throw error(409,'Ambiguous capture reference.');
  const remote=await provider.call('/v2/payments/captures/'+encodeURIComponent(capture));
  const order=safeId(remote?.supplementary_data?.related_ids?.order_id)||linkId(remote,'order');
  if(!order)throw error(409,'Unresolved capture reference.');
  return order;
}
async function reconcileDispute(event){
  const ref=event.orderId;
  const id=safeId(ref.slice('dispute:'.length));
  if(!id||id==='unknown')throw error(409,'Dispute reference unavailable.');
  const remote=await provider.call('/v1/customer/disputes/'+encodeURIComponent(id));
  if(remote?.dispute_id!==id||!Array.isArray(remote.disputed_transactions)||!remote.disputed_transactions.length)throw error(409,'Dispute identity requires review.');
  let matched=0;
  const targets=[];
  for(const transaction of remote.disputed_transactions){
    const capture=safeId(transaction.seller_transaction_id);
    if(!capture)continue;
    const payments=await prisma.payment.findMany({where:{paypalPaymentId:capture,type:'subscription'},include:{subscription:true},take:2});
    const sale=await prisma.recurringSale.findUnique({where:{id:capture},include:{agreement:true}});
    if(payments.length+(sale?1:0)!==1)continue;
    if(sale){
      if(sale.agreement.mode!==getPayPalMode())continue;
      const target='sale:'+sale.id;targets.push(target);
      await engine.locked(sale.agreement.userId,async tx=>{
        const done=await tx.paymentReconciliation.findFirst({where:{target,mode:getPayPalMode(),eventIds:{has:event.id}}});
        if(done)return;
        await tx.payPalWebhookEvent.updateMany({where:{id:event.id,NOT:{reviewTargets:{has:target}}},data:{reviewTargets:{push:target}}});
        const fresh=await tx.recurringAgreement.findUnique({where:{id:sale.agreementId}});
        if(fresh&&!fresh.reviewReason)await tx.recurringAgreement.update({where:{id:fresh.id},data:{reviewReason:'PAYMENT_DISPUTE_REVIEW'}});
      });
      matched++;
    }else{
      const payment=payments[0],sub=payment.subscription;
      if(!sub||(sub.checkoutMode&&sub.checkoutMode!==getPayPalMode()))continue;
      const target='checkout:'+sub.id;targets.push(target);
      await engine.locked(payment.userId,async tx=>{
        const done=await tx.paymentReconciliation.findFirst({where:{target,mode:getPayPalMode(),eventIds:{has:event.id}}});
        if(done)return;
        await tx.payPalWebhookEvent.updateMany({where:{id:event.id,NOT:{reviewTargets:{has:target}}},data:{reviewTargets:{push:target}}});
        const fresh=await tx.userSubscription.findUnique({where:{id:sub.id}});
        if(fresh&&!fresh.checkoutReviewReason)await tx.userSubscription.update({where:{id:sub.id},data:{checkoutReviewReason:'PAYMENT_DISPUTE_REVIEW',checkoutNextCheckAt:null}});
      });
      matched++;
    }
  }
  // A dispute decision alone is not proof of the actual net money movement.
  // Keep the case visible to administrators until a financial review is completed.
  if(matched===remote.disputed_transactions.length&&remote.status==='RESOLVED'&&targets.length&&await prisma.paymentReconciliation.count({where:{mode:getPayPalMode(),eventIds:{has:event.id},target:{in:targets}}})>=new Set(targets).size)return;
  throw Object.assign(error(409,'Dispute requires merchant reconciliation.'),{providerCode:matched?'DISPUTE_REVIEW_REQUIRED':'DISPUTE_TRANSACTION_UNRESOLVED'});
}
async function processEvent(event){
  if(event.processedAt||event.mode!==getPayPalMode())return false;
  const now=new Date();
  if(event.nextAttemptAt>now)return false;
  const next=new Date(now.getTime()+Math.min(3600000,60000*2**Math.min(event.attempts,6)));
  // A lease prevents simultaneous delivery and worker processing of the same event.
  const claimed=await prisma.payPalWebhookEvent.updateMany({where:{id:event.id,processedAt:null,nextAttemptAt:event.nextAttemptAt},data:{nextAttemptAt:next,attempts:{increment:1}}});
  if(!claimed.count)return false;
  try{
    if(disputeEvent(event.eventType))await reconcileDispute(event);
    else if(recurring.isRecurringEvent(event.eventType)){
      let agreementId=event.orderId;
      if(agreementId.startsWith('unresolved:')&&event.recurringSaleId){
        const sale=await prisma.recurringSale.findUnique({where:{id:event.recurringSaleId},include:{agreement:true}});
        agreementId=sale?.agreement?.providerId;
      }
      if(!agreementId||agreementId.startsWith('unresolved:'))throw error(409,'Unresolved recurring agreement.');
      await recurring.reconcileEvent(agreementId,event.recurringSaleId,event.eventType);
      if(event.recurringSaleId&&['PAYMENT.SALE.REFUNDED','PAYMENT.SALE.REVERSED'].includes(event.eventType)){
        const sale=await prisma.recurringSale.findUnique({where:{id:event.recurringSaleId},include:{agreement:true}});
        if(sale&&sale.agreement.providerId===agreementId){const target='sale:'+sale.id;await engine.locked(sale.agreement.userId,async tx=>{
          const done=await tx.paymentReconciliation.findFirst({where:{target,mode:getPayPalMode(),eventIds:{has:event.id}}});if(done)return;
          await tx.payPalWebhookEvent.updateMany({where:{id:event.id,NOT:{reviewTargets:{has:target}}},data:{reviewTargets:{push:target}}});
          await tx.recurringSale.update({where:{id:sale.id},data:{reviewedStatus:null}});
          await tx.recurringAgreement.updateMany({where:{id:sale.agreementId,OR:[{reviewReason:null},{reviewReason:'RECURRING_PAYMENT_REVERSED'}]},data:{reviewReason:'RECURRING_PAYMENT_REVERSED'}});
        });}
      }
    }
    else{
      const order=await resolveOrder(event.orderId);
      if(refundEvent(event.eventType)){
        const payment=await prisma.payment.findUnique({where:{paypalOrderId:order},select:{subscriptionId:true}});
        if(payment?.subscriptionId){const target='checkout:'+payment.subscriptionId;await prisma.payPalWebhookEvent.updateMany({where:{id:event.id,NOT:{reviewTargets:{has:target}}},data:{reviewTargets:{push:target}}});}
        await engine.reconcileRefund(order,event.eventType);
      }
      else{
        try{await engine.finalize(order,undefined,undefined,{allowCapture:event.eventType==='CHECKOUT.ORDER.APPROVED'})}
        catch(e){
          const terminal=e.providerCode==='PAYMENT_ALREADY_SETTLED'||e.providerCode==='PAYMENT_REFUNDED'||(event.eventType==='CHECKOUT.ORDER.APPROVED'&&['CHECKOUT_CLOSED','PAYPAL_ORDER_VOIDED'].includes(e.providerCode));
          if(!terminal)throw e;
        }
      }
    }
    await prisma.payPalWebhookEvent.updateMany({where:{id:event.id,processedAt:null},data:{processedAt:new Date(),lastErrorCode:null}});
    return true;
  }catch(e){
    const code=typeof e.providerCode==='string'&&/^[A-Z0-9_]{1,80}$/.test(e.providerCode)?e.providerCode:'RETRY_'+(Number.isInteger(e.status)?e.status:'UNKNOWN');
    await prisma.payPalWebhookEvent.updateMany({where:{id:event.id,processedAt:null,nextAttemptAt:next},data:{lastErrorCode:code}});
    return false;
  }
}
async function ingest(event){
  const type=event.event_type||event.eventType;
  if(!events.has(type)&&!recurring.isRecurringEvent(type)&&!disputeEvent(type))return {ignored:true};
  if(!safeId(event.id))throw error(400,'Event ID required.');
  const ref=await reference(type,event.resource||{});
  const record=await prisma.payPalWebhookEvent.upsert({where:{id:event.id},update:{},create:{id:event.id,mode:getPayPalMode(),eventType:type,...ref}});
  if(record.mode!==getPayPalMode()||record.eventType!==type||record.orderId!==ref.orderId||record.recurringSaleId!==ref.recurringSaleId)throw error(409,'Event identity conflict.');
  if(record.processedAt)return {duplicate:true};
  // Keep the original synchronous recovery path available when the worker is disabled.
  if(process.env.PAYMENT_RECOVERY_ENABLED!=='true'){
    if(await processEvent(record))return {processed:true};
    const fresh=await prisma.payPalWebhookEvent.findUnique({where:{id:record.id}});
    if(fresh?.processedAt)return {processed:true};
    throw error(503,'Event saved; reconciliation will be retried.');
  }
  return {queued:true};
}
async function drain(){
  const rows=await prisma.payPalWebhookEvent.findMany({where:{mode:getPayPalMode(),processedAt:null,nextAttemptAt:{lte:new Date()}},take:20,orderBy:[{nextAttemptAt:'asc'},{createdAt:'asc'}]});
  for(const event of rows)await processEvent(event);
}
module.exports={ingest,processEvent,drain,reference,resolveOrder};
