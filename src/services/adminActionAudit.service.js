async function record(tx,actor,action,targetId,details={}){
 if(actor?.role!=='ADMIN')return;
 return tx.adminActionAudit.create({data:{adminId:actor.id,action,targetId,details:JSON.parse(JSON.stringify(details))}});
}
module.exports={record};
