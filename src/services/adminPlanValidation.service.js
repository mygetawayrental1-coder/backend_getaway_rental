const {error}=require('./checkoutPolicy');
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
function number(value,label,min,max,integer=false){
 if(!['number','string'].includes(typeof value)||String(value).trim()===''||!/^\d+(?:\.\d+)?$/.test(String(value).trim()))throw error(400,label+' is invalid.');
 const n=Number(value);
 if(!Number.isFinite(n)||n<min||n>max||(integer&&!Number.isInteger(n))||(!integer&&Math.abs(n*100-Math.round(n*100))>1e-6))throw error(400,label+' is invalid.');
 return n;
}
function validatePlan(body,existing=null){
 if(!body||typeof body!=='object'||Array.isArray(body))throw error(400,'Plan data is required.');
 if(!existing||own(body,'name'))if(typeof body.name!=='string'||!body.name.trim()||body.name.trim().length>150)throw error(400,'Enter a valid plan name.');
 if(!existing||own(body,'price'))number(body.price,'Price',0,21474836.47);
 const price=own(body,'price')?Number(body.price):existing?.price;
 const special=own(body,'specialPrice')?body.specialPrice:existing?.specialPrice;
 if(special!=null&&special!==''){const n=number(special,'Special price',0,21474836.47);if(n>0&&n>=price)throw error(400,'Special price must be below the standard price.');}
 if(!existing||own(body,'duration'))if(!['Monthly','Yearly','Quarterly','Annual','Custom'].includes(body.duration))throw error(400,'Choose a valid billing duration.');
 if(own(body,'status')&&!['Active','Inactive'].includes(body.status))throw error(400,'Invalid plan status.');
 if(own(body,'priceUnit')&&!['FLAT','PER_LISTING'].includes(body.priceUnit))throw error(400,'Invalid price unit.');
 if(own(body,'maxProperties'))number(body.maxProperties,'Listing allowance',1,2147483647,true);
 for(const k of ['maxPhotos','maxCalendarSyncs'])if(own(body,k)&&body[k]!==null&&body[k]!==''&&body[k]!=='unlimited')number(body[k],k,0,2147483647,true);
 if(own(body,'supportType')&&!['EMAIL','TICKET','NONE'].includes(body.supportType))throw error(400,'Invalid support type.');
 if(own(body,'features')&&(!Array.isArray(body.features)||body.features.some(f=>typeof f!=='string'||f.length>500)||body.features.length>100))throw error(400,'Features must be a list of text values.');
}
module.exports={validatePlan};
