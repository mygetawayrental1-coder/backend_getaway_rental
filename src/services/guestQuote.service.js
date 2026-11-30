function money(value){if(!['number','string'].includes(typeof value)||String(value).trim()===''||!/^\d+(?:\.\d+)?$/.test(String(value).trim()))return 0;const n=Number(value);return Number.isFinite(n)&&n>0&&n<=21474836.47?Math.round(n*100)/100:0}
const round=n=>Math.round(n*100)/100;
function estimateFees(subtotal,charges,customFields,definitions){
 let fields=customFields;
 if(typeof fields==='string'){try{fields=JSON.parse(fields)}catch{fields={}}}
 if(!fields||typeof fields!=='object'||Array.isArray(fields))fields={};
 const active=new Map((definitions||[]).filter(f=>f.section==='pricing'&&f.isActive!==false).map(f=>[f.name,f]));
 const fees=(charges||[]).filter(c=>c.isActive!==false).reduce((sum,c)=>{const value=money(c.value);return sum+(String(c.calcType).toLowerCase()==='flat'?value:round(subtotal*value/100));},0);
 const dynamic=Object.entries(fields).filter(([name])=>active.has(name)).reduce((sum,[,value])=>sum+money(value),0);
 return {serviceFee:round(fees),dynamicFees:round(dynamic),total:round(subtotal+fees+dynamic)};
}
module.exports={estimateFees,money};
