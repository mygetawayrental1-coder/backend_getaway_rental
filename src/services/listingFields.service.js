const RESERVED = new Set(['std_hidden_fields','personal_website_url','social_media_links','virtual_tour_url','__proto__','constructor','prototype']);
const HIDEABLE = new Set(['s14b','s14c','s15','personal_website_url','social_media_links','virtual_tour_url']);
function optionsOf(input) {
    let raw=input;
    if(typeof raw==='string'){try{raw=JSON.parse(raw)}catch{raw=raw.split(',')}}
    if(!Array.isArray(raw)||raw.some(x=>typeof x!=='string'))throw Object.assign(new Error('Options must be a list of text labels.'),{status:400});
    const options=[...new Set(raw.map(x=>x.trim()).filter(Boolean))];
    if(!options.length||options.length>100||options.some(x=>x.length>200))throw Object.assign(new Error('Enter 1–100 nonempty choices (up to 200 characters each).'),{status:400});
    return options;
}
function parseRecord(raw){
    if(raw==null||raw==='')return Object.create(null);
    let value=raw;
    if(typeof raw==='string'){try{value=JSON.parse(raw)}catch{throw Object.assign(new Error('Invalid custom field data.'),{status:400})}}
    if(!value||typeof value!=='object'||Array.isArray(value))throw Object.assign(new Error('Custom fields must be an object.'),{status:400});
    return Object.assign(Object.create(null),value);
}
function validateValues(definitions, incoming, previous, {requireAll=true}={}){
    const existing=parseRecord(previous), next=parseRecord(incoming);
    const result=Object.assign(Object.create(null),existing);
    for(const def of definitions){
        if(!def.isActive||RESERVED.has(def.name))continue;
        const supplied=Object.prototype.hasOwnProperty.call(next,def.name);
        if(!supplied&&!requireAll)continue;
        const value=supplied?next[def.name]:result[def.name];
        const invalid=()=>{throw Object.assign(new Error('Enter a valid value for '+def.label+'.'),{status:400})};
        if(value===undefined||value===null||value===''){
            if(def.required)invalid();
            if(supplied)result[def.name]=null;
            continue;
        }
        if(def.type==='boolean'){
            if(typeof value!=='boolean')invalid();
            result[def.name]=value;
        }else if(def.type==='number'){
            if(!['string','number'].includes(typeof value)||String(value).trim()===''||!Number.isFinite(Number(value)))invalid();
            const num=Number(value);
            const isFee=def.section==='pricing'||/fee|charge|price|cost|housekeeping|cleaning/i.test(def.name+' '+def.label);
            if(isFee&&num<0)throw Object.assign(new Error(def.label+' cannot be negative.'),{status:400});
            result[def.name]=num;
        }else if(def.type==='select'){
            if(typeof value!=='string'||!optionsOf(def.options).includes(value))invalid();
            result[def.name]=value;
        }else{
            if(typeof value!=='string'||value.length>10000||(def.required&&!value.trim()))invalid();
            result[def.name]=value;
        }
    }
    // Existing retired fields are preserved. Do not accept unknown or reserved write keys.
    return result;
}
module.exports={RESERVED,HIDEABLE,optionsOf,validateValues};
