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
 const [rows,total]=await db.$transaction([db.adminActionAudit.findMany({where,orderBy:[{createdAt:'desc'},{id:'desc'}],skip:(page-1)*25,take:25}),db.adminActionAudit.count({where})]);
 return {rows,total,page,limit:25};
}
module.exports={record,list};
