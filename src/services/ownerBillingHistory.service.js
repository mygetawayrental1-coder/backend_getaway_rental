const prisma=require('../config/database');
const billing=require('./billingPeriod.service');
const {error}=require('./checkoutPolicy');
const plan={select:{id:true,name:true,duration:true}};
const termFields={id:true,status:true,createdAt:true,updatedAt:true,startDate:true,endDate:true,billingModel:true,billingInterval:true,billingEndedReason:true,billingPaidMinor:true,checkoutAmountMinor:true,checkoutCurrency:true,checkoutPlanSnapshot:true,checkoutReviewReason:true,plan:true,payment:{select:{amount:true,currency:true,status:true}}};
const minor=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&Number.isSafeInteger(Math.round(v*100))?Math.round(v*100):null;
const validMinor=v=>Number.isSafeInteger(v)&&v>=0;
const reference=v=>typeof v==='string'&&v.trim().length>0;
function retained(value,gross,fallback){if(!validMinor(gross))return null;const n=value??fallback;return validMinor(n)&&n<=gross?n:null;}
const name=t=>typeof t?.checkoutPlanSnapshot?.name==='string'?t.checkoutPlanSnapshot.name:t?.plan?.name||'Subscription';
const finalOrder=s=>['paid','refunded','reversed'].includes(s);
const finalSale=s=>['COMPLETED','REFUNDED','REVERSED','PARTIALLY_REFUNDED'].includes(s);
function term(t){
 const amountMinor=t.payment?minor(t.payment.amount):(t.checkoutAmountMinor??t.billingPaidMinor??null);
 return {id:t.id,planId:t.plan?.id||null,planName:name(t),status:t.status==='ACTIVE'&&!billing.isCurrent(t)?'EXPIRED':t.status,createdAt:t.createdAt,updatedAt:t.updatedAt,startDate:t.status==='PENDING'?null:t.startDate,endDate:t.billingModel&&t.status!=='PENDING'?t.endDate:null,billingModel:t.billingModel,billingInterval:t.billingInterval,reviewRequired:!!t.checkoutReviewReason,amount:amountMinor==null?null:amountMinor/100,amountMinor,currency:t.payment?.currency||t.checkoutCurrency||'USD',paymentStatus:t.payment?.status||null,paymentFailed:t.payment?.status==='failed'||t.billingEndedReason==='PAYMENT_FAILED'};
}
function order(p){
 const gross=minor(p.amount),verified=reference(p.paypalPaymentId)&&finalOrder(p.status)&&gross!==null;
 return {id:p.id,planId:p.subscription?.plan?.id||null,planName:name(p.subscription),status:p.status,paymentFailed:p.status==='failed',createdAt:p.createdAt,updatedAt:p.updatedAt,amount:gross==null?null:gross/100,amountMinor:gross,currency:p.currency,reference:verified?p.paypalPaymentId:null,receiptAvailable:verified,reviewRequired:!!p.subscription?.checkoutReviewReason,retainedMinor:!verified||p.subscription?.checkoutReviewReason?null:retained(p.retainedMinor,gross,p.status==='paid'?gross:0)};
}
function sale(s){
 const verified=finalSale(s.status)&&reference(s.id)&&validMinor(s.amountMinor);
 return {id:s.id,planId:s.agreement.plan.id||null,planName:s.agreement.plan.name,status:s.status,paymentFailed:['FAILED','DECLINED'].includes(s.status),createdAt:s.paidAt,paidAt:s.paidAt,amount:s.amountMinor/100,amountMinor:s.amountMinor,currency:'USD',reference:verified?s.id:null,receiptAvailable:verified,reviewRequired:!!s.agreement.reviewReason,retainedMinor:!verified||s.agreement.reviewReason?null:retained(s.retainedMinor,s.amountMinor,s.status==='COMPLETED'?s.amountMinor:['REFUNDED','REVERSED'].includes(s.status)?0:null)};
}
function positive(v,d,max){if(v===undefined)return d;if(typeof v!=='string'||!/^\d+$/.test(v)||!Number.isSafeInteger(Number(v))||Number(v)<1||Number(v)>max)throw error(400,'Invalid history pagination.');return Number(v);}
async function history(userId,query={}){
 const kind=query.kind??'terms',page=positive(query.page,1,10000),limit=positive(query.limit,10,50);
 const paging={skip:(page-1)*limit,take:limit};
 let model,where,select,mapper,orderBy;
 if(kind==='terms'){model=prisma.userSubscription;where={userId};select={...termFields,plan};mapper=term;orderBy=[{createdAt:'desc'},{id:'desc'}];}
 else if(kind==='orders'){model=prisma.payment;where={userId,type:'subscription'};select={id:true,amount:true,currency:true,status:true,createdAt:true,updatedAt:true,paypalPaymentId:true,retainedMinor:true,subscription:{select:{checkoutPlanSnapshot:true,checkoutReviewReason:true,plan}}};mapper=order;orderBy=[{createdAt:'desc'},{id:'desc'}];}
 else if(kind==='sales'){model=prisma.recurringSale;where={agreement:{userId}};select={id:true,amountMinor:true,retainedMinor:true,status:true,paidAt:true,agreement:{select:{reviewReason:true,plan}}};mapper=sale;orderBy=[{paidAt:'desc'},{id:'desc'}];}
 else throw error(400,'Unknown billing history type.');
 const [total,rows]=await prisma.$transaction([model.count({where}),model.findMany({where,select,orderBy,...paging})],{isolationLevel:'RepeatableRead'});
 return {kind,page,limit,total,hasMore:page*limit<total,rows:rows.map(mapper)};
}
module.exports={history};
