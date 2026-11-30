const prisma=require('../config/database');
const billing=require('./billingPeriod.service');
const {error}=require('./checkoutPolicy');
const ent=require('./propertyEntitlements.service');
async function overview(userId){
 const now=new Date(),soon=new Date(now.getTime()+30*86400000);
 const active=billing.activeWhere(now);
 if(userId){
  const user=await prisma.user.findUnique({where:{id:userId},select:{id:true,role:true,isActive:true}});
  if(!user||user.role==='ADMIN')throw error(404,'Customer not found.');
  const [current,saved,published,latest]=await prisma.$transaction([
   prisma.userSubscription.findFirst({where:{userId,...active},orderBy:{createdAt:'desc'},select:{id:true,status:true,billingModel:true,endDate:true,autoRenew:true,payment:{select:{id:true}},plan:{select:{id:true,name:true,maxProperties:true}}}}),
   prisma.property.count({where:{ownerId:userId}}),
   prisma.property.count({where:ent.publicWhere({ownerId:userId})}),
   prisma.userSubscription.findFirst({where:{userId},orderBy:{createdAt:'desc'},select:{status:true,createdAt:true}})
  ],{isolationLevel:'RepeatableRead'});
  const safeCurrent=current?{...current,manual:!current.billingModel&&!current.payment,payment:undefined}:null;
  return {current:safeCurrent,saved,published,remaining:current?Math.max(0,current.plan.maxProperties-published):0,latest};
 }
 const [activeTerms,expiringTerms,expiredTerms,checkoutReviews,agreementReviews]=await prisma.$transaction([
  prisma.userSubscription.count({where:active}),
  prisma.userSubscription.count({where:{status:'ACTIVE',billingModel:{in:['PREPAID','RECURRING']},endDate:{gt:now,lte:soon}}}),
  prisma.userSubscription.count({where:{OR:[{status:'EXPIRED'},{status:'ACTIVE',billingModel:{in:['PREPAID','RECURRING']},endDate:{lte:now}}]}}),
  prisma.userSubscription.count({where:{checkoutReviewReason:{not:null}}}),
  prisma.recurringAgreement.count({where:{reviewReason:{not:null}}})
 ],{isolationLevel:'RepeatableRead'});
 return {activeTerms,expiringTerms,expiredTerms,checkoutReviews,agreementReviews};
}
module.exports={overview};
