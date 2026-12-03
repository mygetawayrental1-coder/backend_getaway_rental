// Keep the admin's destination/category precedence, but rank eligible records BEFORE pagination.
// Fetch only explicitly ranked matching records, then fill the page from unranked rows.
function normalizedIds(value){return Array.isArray(value)?[...new Set(value.filter(v=>typeof v==='string'||typeof v==='number').map(String).filter(v=>v.length>0&&v.length<=200))]:[];}
async function configuredRanking(db,key,value){
 if(!key||typeof value!=='string'||!value.trim())return [];
 const lookup=value.trim().toLowerCase();
 const row=await db.siteSettings.findUnique({where:{key},select:{value:true}});
 if(!row)return [];
 try{const settings=JSON.parse(row.value);return normalizedIds(settings?.[lookup]??settings?.[lookup.replace(/\s+/g,'-')]);}catch{return [];}
}
async function rankedPage(db,{where,orderBy,include,pagination,ranking=[]}){
 const ids=normalizedIds(ranking);
 const stable=[...(Array.isArray(orderBy)?orderBy:[orderBy]),{id:'asc'}];
 const {skip,take}=pagination;
 const total=await db.property.count({where});
 if(!ids.length)return [await db.property.findMany({where,skip,take,orderBy:stable,include}),total];
 // Query only the IDs the admin explicitly ranked. Retrieve IDs first to avoid loading
 // large property descriptions/reviews for all ranked entries on every search.
 const matches=await db.property.findMany({where:{AND:[where,{OR:[{id:{in:ids}},{propertyId:{in:ids}}]}]},select:{id:true,propertyId:true}});
 const order=new Map(ids.map((id,i)=>[id,i]));
 const index=p=>Math.min(order.get(p.id)??Infinity,order.get(p.propertyId)??Infinity);
 matches.sort((a,b)=>index(a)-index(b)||a.id.localeCompare(b.id));
 const pageIds=matches.slice(skip,skip+take).map(p=>p.id);
 const ranked=pageIds.length?await db.property.findMany({where:{AND:[where,{id:{in:pageIds}}]},include}):[];
 const byId=new Map(ranked.map(p=>[p.id,p]));
 const rows=pageIds.map(id=>byId.get(id)).filter(Boolean);
 const remaining=take-rows.length;
 if(remaining>0){
  const other=await db.property.findMany({where:{AND:[where,{NOT:{id:{in:matches.map(p=>p.id)}}}]},skip:Math.max(0,skip-matches.length),take:remaining,orderBy:stable,include});
  rows.push(...other);
 }
 return [rows,total];
}
module.exports={normalizedIds,configuredRanking,rankedPage};
