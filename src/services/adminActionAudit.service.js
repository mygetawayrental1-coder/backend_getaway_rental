async function record(tx,actor,action,targetId,details={}){
 if(actor?.role!=='ADMIN')return;
 return tx.adminActionAudit.create({data:{adminId:actor.id,action,targetId,details:JSON.parse(JSON.stringify(details))}});
}
const {error}=require('./checkoutPolicy');
async function list(db,query={}){
 const page=query.page===undefined?1:Number(query.page);
 if(!Number.isInteger(page)||page<1||page>10000||Array.isArray(query.page))throw error(400,'Invalid audit page.');
 if(query.targetId!==undefined&&(typeof query.targetId!=='string'||!query.targetId))throw error(400,'Invalid audit target.');
 const where=query.targetId?{targetId:query.targetId}:{};
 if(query.scope==='subscriptions')where.action={in:['PLAN_CREATED','PLAN_UPDATED','PLAN_DEACTIVATED','MANUAL_SUBSCRIPTION_ASSIGNED','MANUAL_SUBSCRIPTION_REVOKED','ADMIN_SUBSCRIPTION_MANAGED']};
 const [rows,total]=await db.$transaction([db.adminActionAudit.findMany({where,orderBy:[{createdAt:'desc'},{id:'desc'}],skip:(page-1)*25,take:25}),db.adminActionAudit.count({where})]);
 const userIds=[...new Set(rows.flatMap(row=>[row.adminId,...((row.action.startsWith('MANUAL_SUBSCRIPTION_')||row.action==='ADMIN_SUBSCRIPTION_MANAGED')?[row.targetId]:[])]))];
 const planIds=[...new Set(rows.flatMap(row=>[...(row.action.startsWith('PLAN_')?[row.targetId]:[]),...(typeof row.details?.planId==='string'?[row.details.planId]:[])]))];
 const [users,plans]=await Promise.all([
  db.user.findMany({where:{id:{in:userIds}},select:{id:true,firstName:true,lastName:true,email:true}}),
  db.subscriptionPlan.findMany({where:{id:{in:planIds}},select:{id:true,name:true}})
 ]);
 const names=new Map(users.map(u=>[u.id,[u.firstName,u.lastName].filter(Boolean).join(' ')||u.email]));
 const planNames=new Map(plans.map(p=>[p.id,p.name]));
 return {rows:rows.map(row=>({...row,actorName:names.get(row.adminId)||null,targetName:row.action.startsWith('PLAN_')?planNames.get(row.targetId)||null:names.get(row.targetId)||null,planName:planNames.get(row.details?.planId)||null})),total,page,limit:25};
}
module.exports={record,list};

