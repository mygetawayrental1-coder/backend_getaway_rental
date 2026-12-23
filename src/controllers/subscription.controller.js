const { Prisma } = require('@prisma/client');
const prisma = require('../config/database');
const { stringifyJsonField, parseJsonField, getPagination, formatPaginatedResponse } = require('../utils/helpers');
const { validateCouponForPlan, applyCoupon } = require('./coupon.controller');
const { reconcileUserRole } = require('../services/subscriptionAccess.service');
const { serializePlanForApi } = require('../utils/listingLinks');
const { isPayPalConfigured } = require('../config/paypal');
const {validatePlan}=require('../services/adminPlanValidation.service');
const audit=require('../services/adminActionAudit.service');
const adminSub=require('../services/adminSubscription.service');
const billingPeriod=require('../services/billingPeriod.service');
async function assertNoDuplicateActivePlanName(tx,{name,status,excludeId,existing}) {
    if(status!=='Active')return;
    const trimmed=String(name||'').trim();
    if(existing&&existing.status==='Active'&&existing.name.trim().toLowerCase()===trimmed.toLowerCase())return; // grandfather unchanged legacy name
    const rows=await tx.subscriptionPlan.findMany({where:{status:'Active',...(excludeId?{id:{not:excludeId}}:{})},select:{id:true,name:true}});
    if(rows.some(r=>r.name.trim().toLowerCase()===trimmed.toLowerCase()))
        throw Object.assign(new Error(`An active plan named "${trimmed}" already exists.`),{status:409});
}
function planWarning(plan){
    return plan.priceUnit==='PER_LISTING'
      ? 'Per-listing price: checkout charges this price once for the full listing allowance. Confirm the intended quantity model (e.g. Gold 1 listing) before changing maxProperties.'
      : null;
}

function parseOptionalIntOrNull(value) {
    if (value === undefined) return undefined;
    if (value === null || value === '' || value === 'unlimited') return null;
    const n = parseInt(value, 10);
    return Number.isNaN(n) ? null : Math.max(0, n);
}

function entitlementFieldsFromBody(body) {
    const data = {};
    if (body.priceUnit !== undefined) {
        data.priceUnit = body.priceUnit === 'PER_LISTING' ? 'PER_LISTING' : 'FLAT';
    }
    if (body.maxPhotos !== undefined) data.maxPhotos = parseOptionalIntOrNull(body.maxPhotos);
    if (body.maxCalendarSyncs !== undefined) {
        data.maxCalendarSyncs = parseOptionalIntOrNull(body.maxCalendarSyncs);
    }
    if (body.bookingManagement !== undefined) {
        data.bookingManagement = body.bookingManagement === true || body.bookingManagement === 'true';
    }
    if (body.supportType !== undefined) {
        const s = String(body.supportType || 'EMAIL').toUpperCase();
        data.supportType = ['EMAIL', 'TICKET', 'NONE'].includes(s) ? s : 'EMAIL';
    }
    for (const key of [
        'personalWebsiteLink',
        'socialMediaLinks',
        'cityClassifiedListing',
        'virtualTourLink',
        'homepageFeaturedListing',
    ]) {
        if (body[key] !== undefined) {
            data[key] = body[key] === true || body[key] === 'true' || body[key] === 1;
        }
    }
    return data;
}

// Get all subscription plans
const getAllPlans = async (req, res) => {
    try {
        const { status } = req.query;

        const isAdmin = req.user?.role === 'ADMIN';
        const where = isAdmin ? {} : { status: 'Active', duration: { not: 'Custom' }, price: { gt: 0 } };
        if (isAdmin && status) where.status = status;
        if (isAdmin) res.set('Cache-Control','private, no-store');

        const plans = await prisma.subscriptionPlan.findMany({
            where,
            orderBy: { price: 'asc' },
        });

        const counts = await adminSub.planSubscriberCounts(prisma, plans.map(p=>p.id));
        const affected = isAdmin ? await adminSub.planAffectedOwners(prisma, plans.map(p=>p.id)) : new Map();
        const formattedPlans = plans.map((plan) => ({...serializePlanForApi(plan, parseJsonField), ...(counts.get(plan.id)||{subscriberCount:0,activeSubscriberCount:0}), ...(isAdmin?{affectedOwners:affected.get(plan.id)||[]}:{}), entitlementWarning: planWarning(plan)}));

        res.json({
            success: true,
            data: formattedPlans,
        });
    } catch (error) {
        console.error('Get all plans error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch plans.',
        });
    }
};

// Get plan by ID
const getPlanById = async (req, res) => {
    try {
        const { id } = req.params;

        const plan = await prisma.subscriptionPlan.findUnique({
            where: { id },
        });

        if (!plan || (req.user?.role !== 'ADMIN' && (plan.status !== 'Active' || plan.duration === 'Custom' || !(plan.price > 0)))) {
            return res.status(404).json({
                success: false,
                message: 'Plan not found.',
            });
        }

        const counts = await adminSub.planSubscriberCounts(prisma, [plan.id]);
        const affected = req.user?.role === 'ADMIN' ? await adminSub.planAffectedOwners(prisma, [plan.id]) : new Map();
        res.json({
            success: true,
            data: {...serializePlanForApi(plan, parseJsonField), ...(counts.get(plan.id)||{subscriberCount:0,activeSubscriberCount:0}), ...(req.user?.role==='ADMIN'?{affectedOwners:affected.get(plan.id)||[]}:{}), entitlementWarning: planWarning(plan)},
        });
    } catch (error) {
        console.error('Get plan by ID error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch plan.',
        });
    }
};

// Create plan (Admin only)
const createPlan = async (req, res) => {
    try {
        const { name, price, specialPrice, duration, features, status, maxProperties } = req.body;

        validatePlan(req.body);
        const plan = await prisma.$transaction(async tx=>{
        await assertNoDuplicateActivePlanName(tx,{name,status:status||'Active'});
        const created=await tx.subscriptionPlan.create({
            data: {
                name: String(name).trim(),
                price: parseFloat(price),
                specialPrice: specialPrice ? parseFloat(specialPrice) : null,
                duration,
                features: stringifyJsonField(features),
                status: status || 'Active',
                maxProperties: maxProperties != null ? Math.max(1, parseInt(maxProperties, 10) || 1) : 1,
                ...entitlementFieldsFromBody(req.body),
            },
        });

        await audit.record(tx,req.user,'PLAN_CREATED',created.id,{name:created.name,maxProperties:created.maxProperties,price:created.price,entitlementWarning:planWarning(created)});return created;},{isolationLevel:'Serializable'});
await require('../utils/revalidate').triggerWebsiteRevalidation({paths:['/pricing','/'],tags:['pricing']});
        res.status(201).json({
            success: true,
            message: 'Plan created successfully.',
            data: {...serializePlanForApi(plan, parseJsonField), subscriberCount:0, activeSubscriberCount:0, entitlementWarning: planWarning(plan)},
        });
    } catch (error) {
        if(error.status)return res.status(error.status).json({success:false,message:error.message});
        console.error('Create plan error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to create plan.',
        });
    }
};

// Update plan (Admin only)
const updatePlan = async (req, res) => {
    try {
        const { id } = req.params;
        const { name, price, specialPrice, duration, features, status, maxProperties } = req.body;

        const existing = await prisma.subscriptionPlan.findUnique({ where: { id } });
        if (!existing) {
            return res.status(404).json({
                success: false,
                message: 'Plan not found.',
            });
        }

        validatePlan(req.body,existing);
        const updateData = {
            ...entitlementFieldsFromBody(req.body),
        };
        if (name) updateData.name = String(name).trim();
        if (price !== undefined) updateData.price = parseFloat(price);
        if (specialPrice !== undefined) updateData.specialPrice = specialPrice ? parseFloat(specialPrice) : null;
        if (duration) updateData.duration = duration;
        if (features !== undefined) updateData.features = stringifyJsonField(features);
        if (status) updateData.status = status;
        if (maxProperties !== undefined) {
            updateData.maxProperties = Math.max(1, parseInt(maxProperties, 10) || 1);
        }

        const plan = await prisma.$transaction(async tx=>{
            const fresh=await tx.subscriptionPlan.findUnique({where:{id}});
            if(!fresh||fresh.updatedAt.getTime()!==existing.updatedAt.getTime())throw Object.assign(Error('Plan changed. Refresh before saving.'),{status:409});
            await assertNoDuplicateActivePlanName(tx,{name:updateData.name??fresh.name,status:updateData.status??fresh.status,excludeId:id,existing:fresh});
            const differs=(a,b)=>typeof a==='number'&&typeof b==='number'?Math.abs(a-b)>0.000001:a!==b;
            const material=Object.keys(updateData).filter(k=>!['name','features','status'].includes(k)&&differs(updateData[k],fresh[k]));
            const counts=await adminSub.planSubscriberCounts(tx,[id]);
            const activeSubscribers=counts.get(id)?.activeSubscriberCount||0;
            const pending=await tx.userSubscription.count({where:{planId:id,status:'PENDING'}});
            const recurring=await tx.recurringAgreement.count({where:{planId:id,providerTerminalAt:null}});
            const confirmSubscriberImpact=req.body.confirmSubscriberImpact===true;
            const guard=adminSub.assertPlanEditAllowed({materialFields:material,previous:fresh,next:updateData,activeSubscriberCount:activeSubscribers,pendingCount:pending,recurringCount:recurring,confirmSubscriberImpact});
            const previous={}; for(const k of material)previous[k]=fresh[k];
            const next=await tx.subscriptionPlan.update({where:{id},data:updateData});
            const nextValues={}; for(const k of material)nextValues[k]=next[k];
            const affectedOwners=await adminSub.planAffectedOwners(tx,[id]);
            await audit.record(tx,req.user,'PLAN_UPDATED',id,{fields:Object.keys(updateData),materialFields:material,priceFields:guard.priceFields,entitlementFields:guard.entitlementFields,previous,next:nextValues,previousMaxProperties:fresh.maxProperties,maxProperties:next.maxProperties,previousStatus:fresh.status,status:next.status,subscriberCount:counts.get(id)?.subscriberCount||0,activeSubscriberCount:activeSubscribers,pendingCount:pending,recurringCount:recurring,confirmSubscriberImpact,effectNote:material.length?'Entitlement increases apply to existing subscribers immediately; entitlement decreases are blocked while active subscribers use the plan; price/duration changes apply to future purchases and renewals, saved checkout keeps its saved amount. Existing listings are not auto-paused; new publishes are blocked while over the limit.':null,entitlementWarning:planWarning(next)});
            return {...next,...(counts.get(id)||{subscriberCount:0,activeSubscriberCount:0}),affectedOwners:affectedOwners.get(id)||[],affectedCount:activeSubscribers,grandfatheredCount:0,pendingCount:pending,recurringCount:recurring};
        },{isolationLevel:'Serializable'});

        const {subscriberCount,activeSubscriberCount,affectedCount,grandfatheredCount,affectedOwners,pendingCount,recurringCount,...planRow}=plan;
        await require('../utils/revalidate').triggerWebsiteRevalidation({paths:['/pricing','/'],tags:['pricing']});
        res.json({
            success: true,
            message: planRow.status==='Inactive'&&existing.status==='Active'
              ? `Plan deactivated. ${affectedCount} active subscriber(s) keep their entitlements until their period end.`
              : 'Plan updated successfully.',
            affectedCount, grandfatheredCount, pendingCount, recurringCount,
            data: {...serializePlanForApi(planRow, parseJsonField), subscriberCount, activeSubscriberCount, affectedCount, grandfatheredCount, affectedOwners, pendingCount, recurringCount, entitlementWarning: planWarning(planRow)},
        });
    } catch (error) {
        if(error.status)return res.status(error.status).json({success:false,message:error.message});
        console.error('Update plan error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to update plan.',
        });
    }
};

// Delete plan (Admin only).
// Plans referenced by UserSubscription cannot be hard-deleted (FK RESTRICT) —
// deactivate them instead so pricing hides them without breaking owner history.
const deletePlan = async (req, res) => {
    try {
        const { id } = req.params;

        const existing = await prisma.subscriptionPlan.findUnique({ where: { id } });
        if (!existing) {
            return res.status(404).json({
                success: false,
                message: 'Plan not found.',
            });
        }

        const result=await prisma.$transaction(async tx=>{
            const counts=await adminSub.planSubscriberCounts(tx,[id]);
            const c=counts.get(id)||{subscriberCount:0,activeSubscriberCount:0};
            const next=await tx.subscriptionPlan.update({where:{id},data:{status:'Inactive'}});
            await audit.record(tx,req.user,'PLAN_DEACTIVATED',id,{previousStatus:existing.status,status:'Inactive',...c,affectedCount:c.activeSubscriberCount,grandfatheredCount:c.activeSubscriberCount,grandfatherNote:'Existing subscribers keep entitlements until period end.'});
            return {plan:next,...c};
        });
await require('../utils/revalidate').triggerWebsiteRevalidation({paths:['/pricing','/'],tags:['pricing']});
        res.json({success:true,softDeleted:true,affectedCount:result.activeSubscriberCount,grandfatheredCount:result.activeSubscriberCount,message:`Plan deactivated. ${result.activeSubscriberCount} active subscriber(s) keep their entitlements until their period end; subscription and payment history is preserved.`,data:{...serializePlanForApi(result.plan,parseJsonField),subscriberCount:result.subscriberCount,activeSubscriberCount:result.activeSubscriberCount,affectedCount:result.activeSubscriberCount,grandfatheredCount:result.activeSubscriberCount}});
    } catch (error) {
        console.error('Delete plan error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to delete plan.',
        });
    }
};

// Subscribe to a plan
const subscribe = async (req, res) => {
    try {
        const sub = await require('../services/checkoutEngine.service').startCheckout(req.user.id, req.body);
        const amount = sub.checkoutAmountMinor == null ? sub.payment?.amount ?? null : sub.checkoutAmountMinor / 100;
        res.status(201).json({ success: true, message: sub.status === 'ACTIVE' ? 'Subscription activated.' : 'Checkout ready.',
            needsPayment: sub.status !== 'ACTIVE', amount, currency: sub.checkoutCurrency || 'USD', data: sub });
    } catch (err) {
        res.status(err.status || (['P2034','P2002'].includes(err.code) ? 409 : 500)).json({ success: false, message: err.status ? err.message : 'Checkout temporarily unavailable. Please retry.',...(err.providerCode?{code:err.providerCode}:{}) });
    }
};

// Get current user's subscription (includes expired/cancelled history)
const getMySubscription = async (req, res) => {
    try {
        const userId = req.user.id;
        const {activeWhere}=billingPeriod;
        const include={plan:true,payment:true};
        const active=await prisma.userSubscription.findFirst({where:{userId,...activeWhere()},include,orderBy:[{endDate:'desc'},{createdAt:'desc'}]});
        const latest = active || await prisma.userSubscription.findFirst({
            where: { userId, status: { in: ['PENDING', 'EXPIRED', 'CANCELLED', 'ACTIVE'] } },
            orderBy: { createdAt: 'desc' }, include,
        });
        const historyRows=await prisma.userSubscription.findMany({
            where:{userId,status:{in:['ACTIVE','EXPIRED','CANCELLED']}},
            orderBy:{createdAt:'desc'},take:20,include,
        });
        const lifecycle=require('../services/subscriptionLifecycle.service');
        const history=historyRows.map(lifecycle.historyRow);
        const paymentFailed=await lifecycle.paymentFailedState(userId,active);
        const amountMinor=latest?(latest.payment?Math.round(latest.payment.amount*100):(latest.checkoutAmountMinor??latest.billingPaidMinor??null)):null;
        const data=latest?{...latest,
            amount:amountMinor==null?null:amountMinor/100,amountMinor,
            currency:latest.payment?.currency||latest.checkoutCurrency||'USD',
            paymentStatus:latest.payment?.status||null,
            paymentFailed:paymentFailed.failed,payment_failed:paymentFailed.failed,
            isExpired:latest.status==='EXPIRED'||(latest.status==='ACTIVE'&&!billingPeriod.isCurrent(latest)),
            history,
        }:null;
        res.json({ success: true, data, history, paymentFailed, payment_failed: paymentFailed.failed });
    } catch (error) {
        console.error('Get my subscription error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch subscription.' });
    }
};

const previewPlanChange = async (req,res) => {
    try {
        const {previewChange} = require('../services/billingPeriod.service');
        if (typeof req.body?.planId !== 'string' || !req.body.planId) return res.status(400).json({success:false,message:'Select a plan.'});
        const result = await require('../services/checkoutEngine.service').locked(req.user.id, async tx => {
            const sub=await tx.userSubscription.findFirst({where:{userId:req.user.id,...billing.activeWhere()},include:{plan:true},orderBy:[{endDate:'desc'},{createdAt:'desc'}]});
            const plan=await tx.subscriptionPlan.findUnique({where:{id:req.body.planId}});
            const billing=require('../services/billingPeriod.service');
            if(!billing.enabled())return previewChange(sub,plan);
            await require('../services/recurringBilling.service').assertNoBlockingAgreement(tx,req.user.id);
            const q=billing.savedQuote(sub,plan);
            await tx.userSubscription.update({where:{id:sub.id},data:{billingQuote:q}});
            const {planEntitlements}=require('../services/subscriptionAccess.service');
            return {...q,available:true,sourcePlan:{name:sub.plan.name,entitlements:planEntitlements(sub.plan)},targetPlan:{name:plan.name,entitlements:planEntitlements(plan)}};
        });
        res.json({success:true,data:result});
    } catch(err) {res.status(err.status||500).json({success:false,message:err.status?err.message:'Billing preview unavailable.'});}
};

// Admin manually assign or update subscription
const adminAssignSubscription = async (req, res) => {
    try {
        const { userId } = req.params;
        const { planId, isCustom, customName, customMaxProperties, customPrice, reason, expectedSubscriptionId, durationDays, endDate, confirmLifetime } = req.body;
        if(customPrice!==undefined&&(typeof customPrice!=='number'||!Number.isFinite(customPrice)||customPrice<0))return res.status(400).json({success:false,message:'Custom price must be zero or more.'});
        let cleanReason;
        try{cleanReason=adminSub.requireReason(reason);}catch(e){return res.status(e.status||400).json({success:false,message:e.message});}
        if(isCustom===true)validatePlan({name:customName||'Custom manual plan',price:0,duration:'Custom',maxProperties:customMaxProperties??1},null,{manualCustom:true});
        if(isCustom!==undefined&&typeof isCustom!=='boolean')return res.status(400).json({success:false,message:'Invalid custom plan selection.'});
        const { locked } = require('../services/checkoutEngine.service');
        const sub = await locked(userId, async tx => {
            await require('../services/recurringBilling.service').assertNoBlockingAgreement(tx,userId);
            const user = await tx.user.findUnique({ where: { id: userId } });
            if (!user || !user.isActive || user.role === 'ADMIN') throw Object.assign(new Error('Active customer required.'), { status: 400 });
            if (await tx.userSubscription.findFirst({ where: { userId, OR: [{ status: 'PENDING' }, { checkoutReviewReason: { not: null } }] } }))
                throw Object.assign(new Error('Resolve the customer checkout before assigning a plan.'), { status: 409 });
            const current=await tx.userSubscription.findFirst({where:{userId,...require('../services/billingPeriod.service').activeWhere()},include:{payment:true}});
            if(expectedSubscriptionId!==undefined&&(current?.id??null)!==expectedSubscriptionId)throw Object.assign(Error('Subscription changed. Refresh before assigning.'),{status:409});
            if(current&&(current.payment||['PREPAID','RECURRING'].includes(current.billingModel)))throw Object.assign(Error('Resolve the existing paid subscription before assigning a manual plan. Use subscription manage actions for paid plans.'),{status:409});
            const plan = isCustom ? await tx.subscriptionPlan.create({ data: {
                name: (customName||'Custom manual plan').trim(), price: customPrice??0, duration: 'Custom',
                maxProperties: Math.max(1, parseInt(customMaxProperties, 10) || 1),
                features: JSON.stringify(['Custom manual limits']), status: 'Inactive'
            } }) : await tx.subscriptionPlan.findUnique({ where: { id: planId || '' } });
            if (!plan||(!isCustom&&plan.status!=='Active')) throw Object.assign(new Error('Active plan not found.'), { status: 404 });
            const now=new Date();
            const resolved=adminSub.resolveAssignEnd({plan,durationDays,endDate,confirmLifetime},now);
            await tx.userSubscription.updateMany({ where: { userId, status: 'ACTIVE' }, data: { status: 'CANCELLED', billingEndedReason:'REPLACED_BY_MANUAL_ASSIGN', billingCancelAt:null, billingNextPlanId:null } });
            const result = await tx.userSubscription.create({ data: {
                userId, planId: plan.id, status: 'ACTIVE', startDate: now, endDate: resolved.endDate,
                billingModel:'MANUAL', billingInterval:adminSub.intervalForPlan(plan), billingPaidMinor:0, autoRenew:false,
            }, include: { plan: true } });
            await tx.user.update({ where: { id: userId }, data: { role: 'OWNER' } });
            await require('../services/propertyEntitlements.service').reconcileListingLimit(tx,userId).catch(()=>null);
            await audit.record(tx,req.user,'MANUAL_SUBSCRIPTION_ASSIGNED',userId,{subscriptionId:result.id,planId:plan.id,previousSubscriptionId:current?.id??null,reason:cleanReason,endDate:resolved.endDate.toISOString(),durationDays:resolved.durationDays,confirmLifetime:confirmLifetime===true});
            return result;
        });
        res.json({ success: true, message: 'Subscription assigned successfully.', data: sub });
    } catch (err) { res.status(err.status || 500).json({ success: false, message: err.status ? err.message : 'Assignment failed.' }); }
};

const adminRevokeManual=async(req,res)=>{
 try{
  const {userId}=req.params,{subscriptionId,confirm,reason}=req.body||{};
  if(typeof subscriptionId!=='string'||confirm!==true||typeof reason!=='string'||!reason.trim()||reason.length>500)return res.status(400).json({success:false,message:'Confirm the manual subscription and enter a reason.'});
  const {locked}=require('../services/checkoutEngine.service');
  const result=await locked(userId,async tx=>{
   const user=await tx.user.findUnique({where:{id:userId}});
   if(!user||user.role==='ADMIN')throw Object.assign(Error('Customer not found.'),{status:404});
   await require('../services/recurringBilling.service').assertNoBlockingAgreement(tx,userId);
   if(await tx.userSubscription.findFirst({where:{userId,OR:[{status:'PENDING'},{checkoutReviewReason:{not:null}}]}}))throw Object.assign(Error('Resolve the pending checkout first.'),{status:409});
   const current=await tx.userSubscription.findFirst({where:{userId,...require('../services/billingPeriod.service').activeWhere()},include:{payment:true}});
   if(!current||current.id!==subscriptionId)throw Object.assign(Error('Subscription changed. Refresh before revoking.'),{status:409});
   if(current.payment||['PREPAID','RECURRING'].includes(current.billingModel))throw Object.assign(Error('Paid access cannot be revoked through manual grant management. Use subscription manage actions.'),{status:409});
   const row=await tx.userSubscription.update({where:{id:current.id},data:{status:'CANCELLED',billingEndedReason:'ADMIN_MANUAL_REVOKED'}});
   await tx.user.updateMany({where:{id:userId,role:'OWNER'},data:{role:'END_USER'}});
   await audit.record(tx,req.user,'MANUAL_SUBSCRIPTION_REVOKED',userId,{subscriptionId:row.id,reason:reason.trim()});
   return {id:row.id,status:row.status};
  });
  res.json({success:true,data:result,message:'Manual subscription revoked.'});
 }catch(err){res.status(err.status||500).json({success:false,message:err.status?err.message:'Revocation failed.'});}
};

// Cancel subscription (Owner or Admin)
const cancelSubscription = async (req, res) => {
    try {
        const billing=require('../services/billingPeriod.service');
        if(billing.enabled()){
            const data=await require('../services/subscriptionLifecycle.service').cancel(req.user.id,req.body);
            return res.json({success:true,message:data.status==='CANCELLED'?'Subscription cancelled.':'Cancellation scheduled.',data});
        }
        const { locked } = require('../services/checkoutEngine.service');
        await locked(req.user.id, async tx => {
            await require('../services/recurringBilling.service').assertNoBlockingAgreement(tx,req.user.id);
            const sub = await tx.userSubscription.findFirst({ where: { userId: req.user.id, status: 'ACTIVE' } });
            if (!sub) throw Object.assign(new Error('No active plan.'), { status: 404 });
            if(await tx.userSubscription.findFirst({where:{userId:req.user.id,OR:[{status:'PENDING'},{checkoutReviewReason:{not:null}}]}}))throw Object.assign(new Error('Resolve the pending checkout first.'),{status:409});
            await tx.userSubscription.update({ where: { id: sub.id }, data: { status: 'CANCELLED' } });
            await tx.user.updateMany({ where: { id: req.user.id, role: 'OWNER' }, data: { role: 'END_USER' } });
        });
        res.json({ success: true, message: 'Subscription cancelled.' });
    } catch (err) { res.status(err.status || 500).json({ success: false, message: err.status ? err.message : 'Cancellation failed.' }); }
};

const billingConfig=async(req,res)=>{
  try{const billing=require('../services/billingPeriod.service'),recurring=require('../services/recurringBilling.service');res.json({success:true,data:{enabled:billing.enabled(),featureFlags:require('../services/featureFlags.service').featureFlags(),recurringPlanIds:await recurring.availablePlanIds()}});}
  catch(e){res.status(503).json({success:false,message:'Billing configuration unavailable.'});}
};
const lifecycleHandler=operation=>async(req,res)=>{try{const service=require('../services/subscriptionLifecycle.service');const data=await service[operation](req.user.id,req.body);res.json({success:true,data});}catch(err){res.status(err.status||500).json({success:false,message:err.status?err.message:'Subscription operation unavailable.'});}};
const adminManageSubscription=async(req,res)=>{
  try{
    const data=await adminSub.manageSubscription(req.user,req.params.userId,req.body||{});
    const labels={cancel_period_end:'Cancellation scheduled for the period end.',cancel_immediate:'Subscription cancelled immediately.',expire:'Subscription expired.',set_end_date:'Subscription end date updated.'};
    res.json({success:true,message:labels[req.body.action]||'Subscription updated.',data});
  }catch(err){res.status(err.status||500).json({success:false,message:err.status?err.message:'Subscription manage failed.'});}
};
const billingHistory=async(req,res)=>{try{res.set('Cache-Control','private, no-store');res.json({success:true,data:await require('../services/ownerBillingHistory.service').history(req.user.id,req.query)});}catch(err){res.status(err.status||500).json({success:false,message:err.status?err.message:'Billing history unavailable.'});}};
module.exports = {
    billingHistory,
    billingConfig,
    billingOverview:lifecycleHandler('overview'),
    scheduleDowngrade:lifecycleHandler('schedule'),
    clearSchedule:lifecycleHandler('clearSchedule'),
    getAllPlans,
    getPlanById,
    createPlan,
    updatePlan,
    deletePlan,
    subscribe,
    getMySubscription,
    cancelSubscription,
    adminAssignSubscription,
    adminManageSubscription,
    adminRevokeManual,
    previewPlanChange,
};
