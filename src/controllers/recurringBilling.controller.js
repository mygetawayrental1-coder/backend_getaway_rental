const service=require('../services/recurringBilling.service');
function handle(fn){return async(req,res)=>{try{const data=await fn(req);res.json({success:true,data});}catch(e){res.status(e.status||500).json({success:false,message:e.status?e.message:'Recurring subscription temporarily unavailable.'});}};}
module.exports={start:handle(req=>service.start(req.user.id,req.body)),current:handle(async req=>service.publicAgreement(await service.currentAgreement(req.user.id))),verify:handle(req=>service.verify(req.user.id,req.params.id)),cancel:handle(req=>service.cancel(req.user.id,req.params.id))};
