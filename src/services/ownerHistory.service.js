const prisma=require('../config/database');
const {activeWhere}=require('./billingPeriod.service');
// A cancelled checkout is not proof of a past hosting entitlement.
const historicalWhere=userId=>({userId,status:{in:['ACTIVE','EXPIRED','CANCELLED']},OR:[{billingModel:'RECURRING',recurringSaleId:{not:null}},{checkoutAmountMinor:0},{payment:{is:{status:{in:['paid','refunded','reversed']}}}}]});
async function hasOwnerHistory(userId,db=prisma){
 if(!userId)return false;
 const [property,subscription,manual]=await Promise.all([
  db.property.findFirst({where:{ownerId:userId},select:{id:true}}),
  db.userSubscription.findFirst({where:{OR:[{userId,...activeWhere()},historicalWhere(userId)]},select:{id:true}}),
  db.adminActionAudit.findFirst({where:{targetId:userId,action:'MANUAL_SUBSCRIPTION_ASSIGNED'},select:{id:true}})
 ]);
 return !!(property||subscription||manual);
}
function requireExistingHost({allowAdmin=false}={}){
 return async(req,res,next)=>{
  if(!req.user)return res.status(401).json({success:false,message:'Authentication required.'});
  if(req.user.role==='ADMIN')return allowAdmin?next():res.status(403).json({success:false,message:'Owner access required.'});
  if(req.user.role==='OWNER')return next();
  try{if(req.user.role==='END_USER'&&await hasOwnerHistory(req.user.id))return next();return res.status(403).json({success:false,message:'Existing hosting account required.'});}
  catch(err){return next(err);}
 };
}
module.exports={historicalWhere,hasOwnerHistory,requireExistingHost};
