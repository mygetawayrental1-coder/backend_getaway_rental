const {createHash}=require('node:crypto');
function accountPrefix(userId){
 if(typeof userId!=='string'||!userId)throw new Error('Authenticated upload owner required.');
 return 'accounts/'+createHash('sha256').update(userId).digest('hex');
}
function uploadKey(raw){
 if(typeof raw!=='string'||raw.length>600||!raw)return null;
 const parts=raw.split('/');
 if(parts.length>12||parts.some(p=>!p||p==='.'||p==='..'))return null;
 if(parts.slice(0,-1).some(p=>!/^[A-Za-z0-9_-]{1,64}$/.test(p)))return null;
 if(!/^[A-Za-z0-9_-]{1,160}\.(?:jpe?g|jfif|jpe|png|gif|webp)$/i.test(parts.at(-1)))return null;
 return parts.join('/');
}
function canDeleteUpload(user,key){
 const normalized=uploadKey(key);
 if(!user?.id||!normalized)return false;
 if(user.role==='ADMIN')return true;
 return normalized.startsWith(accountPrefix(user.id)+'/');
}
module.exports={accountPrefix,uploadKey,canDeleteUpload};
