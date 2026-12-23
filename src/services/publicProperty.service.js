// Public response fields are explicitly enumerated so new DB columns are private by default.
const pick=(row,keys)=>Object.fromEntries(keys.filter(k=>row&&Object.prototype.hasOwnProperty.call(row,k)).map(k=>[k,row[k]]));
const propertyKeys=['id','propertyId','slug','propertyName','about','description','location','state','country','latitude','longitude','locationId','guests','bedrooms','bathrooms','kitchens','minRate','nightlyRate','displayPrice','weekendRate','weeklyRate','monthlyRate','discountPercent','additionalCharges','ratePeriodStart','ratePeriodEnd','rentalType','areaM2','amenities','suitability','images','videoUrl','personalWebsiteUrl','virtualTourUrl','socialMediaUrls','cityClassified','policyAndHouseRules','policyDetails','checkInTime','checkOutTime','minNights','maxNights','status','isFeatured','isNew','sortOrder','seoPathPrefix','seoTitle','seoDescription','seoKeywords','seoCanonicalUrl','seoSchemaType','seoSchemaDescription','seoSchemaExtra','createdAt','updatedAt','ownerId','averageRating','reviewCount'];
const ownerKeys=['id','firstName','lastName','profilePic','about','createdAt'];
const reviewKeys=['id','propertyId','authorName','sleepRating','locationRating','serviceRating','clearnessRating','roomsRating','overallRating','text','ownerReply','ownerRepliedAt','isApproved','createdAt','updatedAt'];
function publicReview(row){return {...pick(row,reviewKeys),...(row?.property?{property:pick(row.property,['id','propertyId','propertyName','slug'])}:{})};}
function publicProperty(row,customNames=[]){
 const out=pick(row,propertyKeys);
 const base=out.nightlyRate>0?out.nightlyRate:(out.minRate||0); const disc=Math.min(100,Math.max(0,Number(out.discountPercent)||0)); out.displayPrice=Math.round(base*(1-disc/100)*100)/100;
 if(row.owner)out.owner=pick(row.owner,ownerKeys);
 if(row.catalogLocation)out.catalogLocation=pick(row.catalogLocation,['id','name','slug','type','parentId','image','description','lat','lng','sortOrder','isActive']);
 if(Array.isArray(row.seasonalPrices))out.seasonalPrices=row.seasonalPrices.filter(s=>s.isActive!==false).map(s=>pick(s,['id','name','startDate','endDate','nightlyRate','weekendRate','isActive']));
 if(Array.isArray(row.reviews))out.reviews=row.reviews.filter(r=>r.isApproved!==false).map(publicReview);
 let raw=row.customFields;
 if(typeof raw==='string'){try{raw=JSON.parse(raw)}catch{raw=null;}}
 if(raw&&typeof raw==='object'&&!Array.isArray(raw))out.customFields=pick(raw,customNames);
 return out;
}
module.exports={publicProperty,publicReview};
