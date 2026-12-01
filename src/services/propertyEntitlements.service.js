const prisma=require('../config/database');
const {activeWhere}=require('./billingPeriod.service');
const {error}=require('./checkoutPolicy');
const {publicProperty}=require('./publicProperty.service');
const enabled=()=>process.env.V21_ENTITLEMENTS_ENABLED==='true';
function publicWhere(extra={},feature){
  const active=activeWhere();
  if(feature&&enabled())active.plan={is:{[feature]:true}};
  return {AND:[extra,{status:'Active',ownerPublicationPaused:false,listingPausedByPlan:false,owner:{is:{isActive:true,OR:[{role:'ADMIN'},{subscriptions:{some:active}}]}}}]};
}
async function assertPublic(id,tx=prisma,feature){
  const property=await tx.property.findFirst({where:publicWhere({id},feature)});
  if(!property)throw error(404,'Property not found or no longer available.');
  return property;
}
async function getEntitlements(ownerId,tx=prisma){
  const user=await tx.user.findUnique({where:{id:ownerId},select:{role:true,isActive:true}});
  if(!user?.isActive)return null;
  if(user.role==='ADMIN')return {admin:true};
  const sub=await tx.userSubscription.findFirst({where:{userId:ownerId,...activeWhere()},include:{plan:true}});
  return sub?require('./subscriptionAccess.service').planEntitlements(sub.plan):null;
}
function decoded(v,fallback){try{return typeof v==='string'?JSON.parse(v):v??fallback}catch{return fallback}}
function allowedCalendars(property,ent){
  const obj=decoded(property.icalUrls,{});
  if(!obj||typeof obj!=='object'||Array.isArray(obj)||!ent)return {};
  const entries=Object.entries(obj).filter(([,v])=>typeof v==='string'&&v.trim());
  return Object.fromEntries(ent.admin||ent.maxCalendarSyncs==null?entries:entries.slice(0,Math.max(0,ent.maxCalendarSyncs)));
}
function project(property,ent){
  if(!property)return property;
  const p={...property};
  // Calendar feeds may contain private tokens; never expose them through public APIs.
  delete p.icalUrls;
  delete p.seoBacklinks;
  if(!ent?.admin){
    const images=decoded(p.images,[]);
    p.images=Array.isArray(images)?images.slice(0,ent?.maxPhotos??(ent?images.length:0)):[];
    if(!ent?.personalWebsiteLink)p.personalWebsiteUrl=null;
    if(!ent?.socialMediaLinks)p.socialMediaUrls=null;
    if(!ent?.virtualTourLink)p.virtualTourUrl=null;
    if(!ent?.cityClassifiedListing)p.cityClassified=false;
    if(!ent?.homepageFeaturedListing)p.isFeatured=false;
  }
  return p;
}
async function publicRows(rows,tx=prisma){
  if(!rows.length)return [];
  // Re-check visibility at serialization, including clock-based expiry. Do not leak a
  // listing that changed between the catalog query and the serialization step.
  const visible=await tx.property.findMany({where:publicWhere({id:{in:rows.map(p=>p.id)}}),select:{id:true,ownerId:true}});
  const map=new Map(visible.map(p=>[p.id,p.ownerId]));
  const owners=[...new Set(visible.map(p=>p.ownerId))];
  const [users,subs]=await Promise.all([
    tx.user.findMany({where:{id:{in:owners},isActive:true},select:{id:true,role:true}}),
    tx.userSubscription.findMany({where:{userId:{in:owners},...activeWhere()},include:{plan:true}})
  ]);
  const ent=new Map(subs.map(s=>[s.userId,require('./subscriptionAccess.service').planEntitlements(s.plan)]));
  for(const u of users)if(u.role==='ADMIN')ent.set(u.id,{admin:true});
  const permitted=rows.filter(p=>map.has(p.id)&&ent.has(map.get(p.id)));
  const names=permitted.some(p=>p.customFields)?(await tx.dynamicField.findMany({where:{isActive:true},select:{name:true}})).map(f=>f.name):[];
  return permitted.map(p=>publicProperty(enabled()?project(p,ent.get(map.get(p.id))):p,names));
}
async function chooseListings(userId,ids){
  if(!enabled())throw error(503,'Listing selection is not enabled.');
  if(!Array.isArray(ids)||!ids.every(id=>typeof id==='string')||new Set(ids).size!==ids.length||ids.length>1000)throw error(400,'Select valid, unique listing IDs.');
  return require('./checkoutEngine.service').locked(userId,async tx=>{
    const ent=await getEntitlements(userId,tx);
    if(!ent||ent.admin)throw error(403,'An active hosting plan is required.');
    if(ids.length>ent.maxProperties)throw error(400,'Selection exceeds your plan listing limit.');
    const rows=await tx.property.findMany({where:{ownerId:userId,status:'Active',ownerPublicationPaused:false},select:{id:true}});
    if(ids.some(id=>!rows.some(p=>p.id===id)))throw error(400,'Only your eligible listings can be selected.');
    if(ids.length!==Math.min(rows.length,ent.maxProperties))throw error(400,'Select exactly the number of listings available under your plan.');
    await tx.property.updateMany({where:{ownerId:userId,listingPriority:{not:0}},data:{listingPriority:0}});
    if(ids.length)await tx.property.updateMany({where:{ownerId:userId,id:{in:ids}},data:{listingPriority:1}});
    return tx.property.findMany({where:{ownerId:userId,status:{not:'Deleted'}},orderBy:[{listingPriority:'desc'},{createdAt:'asc'},{id:'asc'}]});
  });
}
async function assertNewBooking(propertyId,tx=prisma){
  await assertPublic(propertyId,tx,'bookingManagement');
}
async function assertCalendar(propertyId,source,url,tx=prisma){
  const property=await tx.property.findUnique({where:{id:propertyId}});
  if(!property)throw error(404,'Property not found.');
  const ent=await getEntitlements(property.ownerId,tx);
  const allowed=allowedCalendars(property,ent);
  if(!ent||property.status!=='Active'||property.ownerPublicationPaused||property.listingPausedByPlan|| (enabled()&&!ent.admin&&allowed[source]!==url))throw error(403,'This calendar connection is paused or not included in your plan.');
}
function changedPayload(previous,next){
  const same=(a,b)=>JSON.stringify(decoded(a,a))===JSON.stringify(decoded(b,b));
  const payload={};
  if(next.images!==undefined&&!same(previous.images,next.images))payload.photoCount=decoded(next.images,[]).length;
  for(const key of ['icalUrls','personalWebsiteUrl','virtualTourUrl','socialMediaUrls','cityClassified','isFeatured']){
    if(next[key]!==undefined&&!same(previous[key],next[key]))payload[key]=next[key];
  }
  return payload;
}
async function assertOwnerMutation(userId,tx=prisma){
  if(!enabled())return;
  if(!await getEntitlements(userId,tx))throw error(403,'An active hosting plan is required.');
}
async function setPublication(userId,id,publish){
  if(!enabled())throw error(503,'Publication controls are not enabled.');
  if(typeof publish!=='boolean'||typeof id!=='string')throw error(400,'Confirm whether to publish the listing.');
  return require('./checkoutEngine.service').locked(userId,async tx=>{
    const ent=await getEntitlements(userId,tx);
    if(!ent||ent.admin)throw error(403,'An active hosting plan is required.');
    const row=await tx.property.findFirst({where:{id,ownerId:userId}});
    if(!row)throw error(404,'Listing not found.');
    if(row.status!=='Active')throw error(409,'Only an administrator can change this listing moderation status.');
    if(publish&&row.ownerPublicationPaused){
      const count=await tx.property.count({where:{ownerId:userId,status:'Active',listingPausedByPlan:false,ownerPublicationPaused:false}});
      if(count>=ent.maxProperties)throw error(409,'Your listing limit is reached. Pause another listing or upgrade.');
    }
    await tx.property.update({where:{id},data:{ownerPublicationPaused:!publish}});
    return tx.property.findUnique({where:{id}});
  });
}
module.exports={setPublication,enabled,publicWhere,assertPublic,getEntitlements,allowedCalendars,project,publicRows,chooseListings,assertNewBooking,assertCalendar,changedPayload,assertOwnerMutation};
