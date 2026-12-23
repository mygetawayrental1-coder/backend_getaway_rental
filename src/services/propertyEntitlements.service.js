const prisma=require('../config/database');
const {activeWhere}=require('./billingPeriod.service');
const {error}=require('./checkoutPolicy');
const {publicProperty}=require('./publicProperty.service');
const enabled=()=>require('./featureFlags.service').entitlementsEnabled();
// Published = non-deleted, Active, not paused by owner or plan. Drafts,
// Pending/Inactive moderation rows and paused rows never consume quota.
const publishedWhere=(ownerId)=>({ownerId,status:'Active',ownerPublicationPaused:false,listingPausedByPlan:false});
const intendedWhere=(ownerId)=>({ownerId,status:'Active',ownerPublicationPaused:false});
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
  const sub=await tx.userSubscription.findFirst({where:{userId:ownerId,...activeWhere()},include:{plan:true},orderBy:[{endDate:'desc'},{createdAt:'desc'}]});
  return sub?require('./subscriptionAccess.service').planEntitlements(sub.plan):null;
}
function decoded(v,fallback){try{return typeof v==='string'?JSON.parse(v):v??fallback}catch{return fallback}}
function photoCount(row){const images=decoded(row?.images,[]);return Array.isArray(images)?images.length:0;}
function allowedCalendars(property,ent){
  const obj=decoded(property.icalUrls,{});
  if(!obj||typeof obj!=='object'||Array.isArray(obj)||!ent)return {};
  const entries=Object.entries(obj).filter(([,v])=>typeof v==='string'&&v.trim());
  return Object.fromEntries(ent.admin||ent.maxCalendarSyncs==null?entries:entries.slice(0,Math.max(0,ent.maxCalendarSyncs)));
}
function project(property,ent){
  if(!property)return property;
  const p={...property};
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
  const visible=await tx.property.findMany({where:publicWhere({id:{in:rows.map(p=>p.id)}}),select:{id:true,ownerId:true}});
  const map=new Map(visible.map(p=>[p.id,p.ownerId]));
  const owners=[...new Set(visible.map(p=>p.ownerId))];
  const [users,subs,published]=await Promise.all([
    tx.user.findMany({where:{id:{in:owners},isActive:true},select:{id:true,role:true}}),
    tx.userSubscription.findMany({where:{userId:{in:owners},...activeWhere()},include:{plan:true},orderBy:[{endDate:'desc'},{createdAt:'desc'}]}),
    tx.property.findMany({where:{ownerId:{in:owners},status:'Active',ownerPublicationPaused:false,listingPausedByPlan:false},select:{id:true,ownerId:true,listingPriority:true,createdAt:true},orderBy:[{listingPriority:'desc'},{createdAt:'asc'},{id:'asc'}]}),
  ]);
  const ent=new Map();
  for(const s of subs)if(!ent.has(s.userId))ent.set(s.userId,require('./subscriptionAccess.service').planEntitlements(s.plan));
  for(const u of users)if(u.role==='ADMIN')ent.set(u.id,{admin:true});
  // Server-side publish-limit cap for pre-existing over-limit data: only the
  // first maxProperties published listings per owner are public.
  const rank=new Map();const seen=new Map();
  for(const row of published){const n=(seen.get(row.ownerId)||0)+1;seen.set(row.ownerId,n);rank.set(row.id,n);}
  const withinLimit=(row)=>{const e=ent.get(row.ownerId);return !!e&&(e.admin||(rank.get(row.id)||Infinity)<=e.maxProperties);};
  const permitted=rows.filter(p=>map.has(p.id)&&withinLimit({id:p.id,ownerId:map.get(p.id)}));
  const names=permitted.some(p=>p.customFields)?(await tx.dynamicField.findMany({where:{isActive:true},select:{name:true}})).map(f=>f.name):[];
  return permitted.map(p=>publicProperty(enabled()?project(p,ent.get(map.get(p.id))):p,names));
}
async function overLimitInfo(ownerId,tx=prisma){
  const ent=await getEntitlements(ownerId,tx);
  const [publishedCount,intendedCount,savedCount]=await Promise.all([
    tx.property.count({where:publishedWhere(ownerId)}),
    tx.property.count({where:intendedWhere(ownerId)}),
    tx.property.count({where:{ownerId,status:{not:'Deleted'}}}),
  ]);
  const limit=ent?.admin?null:(ent?.maxProperties??0);
  const excessCount=limit==null?0:Math.max(0,intendedCount-limit);
  return {publishedCount,intendedPublishedCount:intendedCount,savedCount,limit,maxProperties:limit,overLimit:excessCount>0,excessCount,remaining:limit==null?null:Math.max(0,limit-publishedCount)};
}
// Pause excess intended-published listings (listingPausedByPlan) and unpause
// those back within the limit. Owner-paused/draft rows are untouched.
async function reconcileListingLimit(tx,ownerId){
  const ent=await getEntitlements(ownerId,tx);
  const rows=await tx.property.findMany({where:intendedWhere(ownerId),select:{id:true,listingPausedByPlan:true},orderBy:[{listingPriority:'desc'},{createdAt:'asc'},{id:'asc'}]});
  const limit=ent?.admin?Infinity:(ent?.maxProperties??0);
  const excess=rows.slice(limit===Infinity?rows.length:limit);
  const within=rows.slice(0,limit===Infinity?rows.length:limit);
  if(within.length)await tx.property.updateMany({where:{id:{in:within.map(r=>r.id)},listingPausedByPlan:true},data:{listingPausedByPlan:false}});
  if(excess.length)await tx.property.updateMany({where:{id:{in:excess.map(r=>r.id)}},data:{listingPausedByPlan:true}});
  return {publishedCount:within.length,intendedPublishedCount:rows.length,limit:limit===Infinity?null:limit,overLimit:excess.length>0,excessCount:excess.length,excessIds:excess.map(r=>r.id)};
}
async function chooseListings(userId,ids){
  if(!Array.isArray(ids)||!ids.every(id=>typeof id==='string')||new Set(ids).size!==ids.length||ids.length>1000)throw error(400,'Select valid, unique listing IDs.');
  return require('./checkoutEngine.service').locked(userId,async tx=>{
    const ent=await getEntitlements(userId,tx);
    if(!ent||ent.admin)throw error(403,'An active hosting plan is required.');
    if(ids.length>ent.maxProperties)throw error(400,'Selection exceeds your plan listing limit.');
    const rows=await tx.property.findMany({where:intendedWhere(userId),select:{id:true}});
    if(ids.some(id=>!rows.some(p=>p.id===id)))throw error(400,'Only your eligible listings can be selected.');
    if(ids.length!==Math.min(rows.length,ent.maxProperties))throw error(400,'Select exactly the number of listings available under your plan.');
    await tx.property.updateMany({where:{ownerId:userId,status:'Active',ownerPublicationPaused:false},data:{listingPriority:0,listingPausedByPlan:true}});
    if(ids.length)await tx.property.updateMany({where:{ownerId:userId,id:{in:ids}},data:{listingPriority:1,listingPausedByPlan:false}});
    const all=await tx.property.findMany({where:{ownerId:userId,status:{not:'Deleted'}},orderBy:[{listingPriority:'desc'},{createdAt:'asc'},{id:'asc'}]});
    return all.map(row=>({...row,isOverPlanLimit:row.status==='Active'&&!row.ownerPublicationPaused&&row.listingPausedByPlan}));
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
  // Limits/active-plan requirement are enforced even if the entitlements
  // feature-projection flag is explicitly disabled.
  if(!await getEntitlements(userId,tx))throw error(403,'An active hosting plan is required.');
}
async function setPublication(userId,id,publish){
  if(typeof publish!=='boolean'||typeof id!=='string')throw error(400,'Confirm whether to publish the listing.');
  return require('./checkoutEngine.service').locked(userId,async tx=>{
    const ent=await getEntitlements(userId,tx);
    if(!ent||ent.admin)throw error(403,'An active hosting plan is required.');
    const row=await tx.property.findFirst({where:{id,ownerId:userId}});
    if(!row)throw error(404,'Listing not found.');
    if(row.status==='Deleted')throw error(409,'Archived listings cannot be published.');
    if(!publish){
      if(row.status==='Draft')return row;
      if(row.status!=='Active')throw error(409,'Only an administrator can change this listing moderation status.');
      await tx.property.update({where:{id},data:{ownerPublicationPaused:true}});
      return tx.property.findUnique({where:{id}});
    }
    if(!['Active','Draft'].includes(row.status))throw error(409,'Only an administrator can change this listing moderation status.');
    if(photoCount(row)<5)throw error(400,'Upload at least 5 photos before publishing.');
    const alreadyPublished=row.status==='Active'&&!row.ownerPublicationPaused&&!row.listingPausedByPlan;
    if(!alreadyPublished){
      const count=await tx.property.count({where:{...publishedWhere(userId),id:{not:id}}});
      if(count>=ent.maxProperties)throw error(409,'Your listing limit is reached. Pause another listing or upgrade.');
    }
    await tx.property.update({where:{id},data:{status:'Active',ownerPublicationPaused:false,listingPausedByPlan:false}});
    return tx.property.findUnique({where:{id}});
  });
}
module.exports={setPublication,enabled,publicWhere,publishedWhere,intendedWhere,assertPublic,getEntitlements,allowedCalendars,project,publicRows,chooseListings,assertNewBooking,assertCalendar,changedPayload,assertOwnerMutation,overLimitInfo,reconcileListingLimit,photoCount};
