const {error}=require('./checkoutPolicy');
async function archiveProperty(tx,id,actor){
 const property=await tx.property.findUnique({where:{id}});
 if(!property)throw error(404,'Property not found.');
 if(actor.role!=='ADMIN'&&property.ownerId!==actor.id)throw error(403,'Access denied.');
 if(property.status==='Deleted')return property;
 const count=await tx.booking.count({where:{propertyId:id,status:{in:['CONFIRMED','ONGOING']}}});
 if(count)throw error(409,'Complete or properly cancel existing confirmed and ongoing bookings before deleting. You can unpublish the listing instead.');
 // No delete operations: all foreign keys, booking payments, requests and reviews remain intact.
 const result=await tx.property.update({where:{id},data:{status:'Deleted',isFeatured:false,ownerPublicationPaused:true,listingPausedByPlan:true,listingPriority:0}});
 if(actor.role==='ADMIN')await require('./adminActionAudit.service').record(tx,actor,'PROPERTY_ARCHIVED',id,{previousStatus:property.status});
 return result;
}
module.exports={archiveProperty};
