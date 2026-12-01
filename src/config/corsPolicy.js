const canonicalOrigins=['https://mygetawayrental.com','https://www.mygetawayrental.com','https://getawayrentaladmin-production.up.railway.app','https://getawayrentalwebsite-production.up.railway.app'];
function exactOrigin(value){
 try{const url=new URL(value);if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||url.pathname!=='/')return null;return url.origin;}catch{return null;}
}
function allowedOrigins(env=process.env){
 const configured=[env.WEBSITE_URL,env.FRONTEND_URL,...String(env.CORS_ALLOWED_ORIGINS||'').split(',')].filter(Boolean).map(x=>exactOrigin(String(x).trim())).filter(Boolean);
 const dev=env.NODE_ENV!=='production'?['http://localhost:3000','http://localhost:5173','http://localhost:4173','http://127.0.0.1:3000','http://127.0.0.1:5173']:[];
 return new Set([...canonicalOrigins,...configured,...dev]);
}
function corsPolicy(env=process.env){
 const allowed=allowedOrigins(env);
 return {origin(origin,cb){
   // Native clients, SSR and signed provider webhooks do not require browser CORS.
   if(!origin)return cb(null,false);
   if(allowed.has(origin))return cb(null,true);
   return cb(Object.assign(new Error('Origin not allowed.'),{status:403}));
 },credentials:false,methods:['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'],allowedHeaders:['Content-Type','Authorization','Accept'],maxAge:600};
}
module.exports={allowedOrigins,corsPolicy,exactOrigin};
