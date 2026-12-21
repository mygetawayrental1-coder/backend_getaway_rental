const {error}=require('./checkoutPolicy');
const minorAmount=value=>{
 if(!['number','string'].includes(typeof value)||!/^\d+(?:\.\d{1,2})?$/.test(String(value).trim()))throw error(400,'Enter a valid amount with up to two decimal places.');
 const minor=Math.round(Number(value)*100);
 if(!Number.isSafeInteger(minor)||minor<=0||minor>2147483647)throw error(400,'Enter a positive refund amount.');
 return minor;
};
function refundDraft(input){
 const {amount,method,reference,reason,refundedAt,requestId}=input||{};
 if(typeof requestId!=='string'||!/^[a-zA-Z0-9-]{16,80}$/.test(requestId))throw error(400,'Refund request reference is invalid.');
 if(typeof method!=='string'||!method.trim()||method.length>80||typeof reason!=='string'||!reason.trim()||reason.length>500||reference!=null&&(typeof reference!=='string'||reference.length>150))throw error(400,'Enter the refund method and reason.');
 if(typeof refundedAt!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(refundedAt))throw error(400,'Enter a refund date.');
 const date=new Date(refundedAt+'T00:00:00Z');
 if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==refundedAt||date.getTime()>Date.now()+86400000)throw error(400,'Enter a valid refund date.');
 return {amountMinor:minorAmount(amount),method:method.trim(),reference:reference?.trim()||null,reason:reason.trim(),refundedAt:date,requestId};
}
function refundTotal(payment){return (payment.refunds||[]).reduce((n,r)=>n+r.amountMinor,0)}
function totals(payments){
 let paid=0,refunded=0;
 for(const p of payments){if(p.status==='PAID'){paid+=Math.round(p.amount*100);refunded+=refundTotal(p)}else if(p.status==='REFUNDED'){paid+=Math.round(p.amount*100);refunded+=Math.round(p.amount*100)}}
 return {paid,refunded,net:paid-refunded};
}
async function withBookingLock(db,bookingId,ownerId,fn){
 return db.$transaction(async tx=>{
  const locked=await tx.$queryRaw`SELECT b."id" FROM "Booking" b JOIN "Property" p ON p."id"=b."propertyId" WHERE b."id"=${bookingId} AND p."ownerId"=${ownerId} FOR UPDATE OF b`;
  if(!locked.length)throw error(404,'Booking not found.');
  return fn(tx);
 });
}
async function recordRefund(db,ownerId,paymentId,input){
 const draft=refundDraft(input);
 const original=await db.bookingPayment.findFirst({where:{id:paymentId,booking:{property:{ownerId}}},select:{bookingId:true}});
 if(!original)throw error(404,'Payment not found.');
 return withBookingLock(db,original.bookingId,ownerId,async tx=>{
  const existing=await tx.bookingRefund.findUnique({where:{ownerId_requestId:{ownerId,requestId:draft.requestId}}});
  if(existing){
   if(existing.paymentId!==paymentId||existing.amountMinor!==draft.amountMinor||existing.method!==draft.method||existing.reason!==draft.reason||existing.reference!==draft.reference||existing.refundedAt.getTime()!==draft.refundedAt.getTime())throw error(409,'This refund request was already used for different details.');
   return existing;
  }
  const payment=await tx.bookingPayment.findUnique({where:{id:paymentId},include:{refunds:true}});
  if(!payment||payment.bookingId!==original.bookingId||payment.status!=='PAID'||payment.currency!=='USD')throw error(409,'Only a recorded USD payment can be refunded.');
  if(draft.refundedAt < new Date((payment.paidAt||payment.createdAt).toISOString().slice(0,10)+'T00:00:00Z'))throw error(400,'Refund date cannot be before the payment date.');
  if(draft.amountMinor>Math.round(payment.amount*100)-refundTotal(payment))throw error(400,'Refund cannot exceed the remaining paid amount.');
  return tx.bookingRefund.create({data:{...draft,paymentId,ownerId}});
 });
}
module.exports={recordRefund,refundDraft,refundTotal,totals,withBookingLock,minorAmount};
