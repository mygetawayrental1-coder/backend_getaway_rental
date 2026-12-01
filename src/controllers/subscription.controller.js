const { Prisma } = require('@prisma/client');
const prisma = require('../config/database');
const { stringifyJsonField, parseJsonField, getPagination, formatPaginatedResponse } = require('../utils/helpers');
const { validateCouponForPlan, applyCoupon } = require('./coupon.controller');
const { reconcileUserRole } = require('../services/subscriptionAccess.service');
const { serializePlanForApi } = require('../utils/listingLinks');
const { isPayPalConfigured } = require('../config/paypal');
const {validatePlan}=require('../services/adminPlanValidation.service');
const audit=require('../services/adminActionAudit.service');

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
        const where = isAdmin ? {} : { status: 'Active' };
        if (isAdmin && status) where.status = status;
        if (isAdmin) res.set('Cache-Control','private, no-store');

        const plans = await prisma.subscriptionPlan.findMany({
            where,
            orderBy: { price: 'asc' },
        });

        const formattedPlans = plans.map((plan) => serializePlanForApi(plan, parseJsonField));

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

        if (!plan || (req.user?.role !== 'ADMIN' && plan.status !== 'Active')) {
            return res.status(404).json({
                success: false,
                message: 'Plan not found.',
            });
        }

        res.json({
            success: true,
            data: serializePlanForApi(plan, parseJsonField),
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
        const created=await tx.subscriptionPlan.create({
            data: {
                name,
                price: parseFloat(price),
                specialPrice: specialPrice ? parseFloat(specialPrice) : null,
                duration,
                features: stringifyJsonField(features),
                status: status || 'Active',
                maxProperties: maxProperties != null ? Math.max(1, parseInt(maxProperties, 10) || 1) : 1,
                ...entitlementFieldsFromBody(req.body),
            },
        });

        await audit.record(tx,req.user,'PLAN_CREATED',created.id,{name:created.name,maxProperties:created.maxProperties,price:created.price});return created;});
        res.status(201).json({
            success: true,
            message: 'Plan created successfully.',
            data: serializePlanForApi(plan, parseJsonField),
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
        if (name) updateData.name = name;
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
            const material=Object.keys(updateData).filter(k=>!['name','features','status'].includes(k)&&updateData[k]!==fresh[k]);
            if(material.length&&(await tx.userSubscription.count({where:{planId:id,status:{in:['ACTIVE','PENDING']}}})||await tx.recurringAgreement.count({where:{planId:id,providerTerminalAt:null}})))throw Object.assign(Error('This plan has existing subscription commitments. Create a replacement plan instead of changing its price or entitlements.'),{status:409});
            const next=await tx.subscriptionPlan.update({where:{id},data:updateData});
            await audit.record(tx,req.user,'PLAN_UPDATED',id,{fields:Object.keys(updateData),previousMaxProperties:fresh.maxProperties,maxProperties:next.maxProperties,previousStatus:fresh.status,status:next.status});return next;
        },{isolationLevel:'Serializable'});

        res.json({
            success: true,
            message: 'Plan updated successfully.',
            data: serializePlanForApi(plan, parseJsonField),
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

        const plan=await prisma.$transaction(async tx=>{
            const next=await tx.subscriptionPlan.update({where:{id},data:{status:'Inactive'}});
            await audit.record(tx,req.user,'PLAN_DEACTIVATED',id,{previousStatus:existing.status,status:'Inactive'});
            return next;
        });
        res.json({success:true,softDeleted:true,message:'Plan deactivated. Existing subscription and payment history is preserved.',data:plan});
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

// Get current user's subscription
const getMySubscription = async (req, res) => {
    try {
        const userId = req.user.id;

        const {activeWhere}=require('../services/billingPeriod.service');
        const active=await prisma.userSubscription.findFirst({where:{userId,...activeWhere()},include:{plan:true,payment:true}});
        const subscription = active || await prisma.userSubscription.findFirst({
            where: {
                userId,
                status: { in: ['PENDING', 'COMPLETED'] },
            },
            orderBy: { createdAt: 'desc' },
            include: {
                plan: true,
                payment: true,
            },
        });

        res.json({
            success: true,
            data: subscription,
        });
    } catch (error) {
        console.error('Get my subscription error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch subscription.',
        });
    }
};

const previewPlanChange = async (req,res) => {
    try {
        const {previewChange} = require('../services/billingPeriod.service');
        if (typeof req.body?.planId !== 'string' || !req.body.planId) return res.status(400).json({success:false,message:'Select a plan.'});
        const result = await require('../services/checkoutEngine.service').locked(req.user.id, async tx => {
            const sub=await tx.userSubscription.findFirst({where:{userId:req.user.id,status:'ACTIVE'},include:{plan:true}});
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
        const { planId, isCustom, customName, customMaxProperties, reason, expectedSubscriptionId } = req.body;
        if(reason!==undefined&&(typeof reason!=='string'||!reason.trim()||reason.length>500))return res.status(400).json({success:false,message:'Enter a valid administrative reason.'});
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
            if(current&&(current.billingModel||current.payment))throw Object.assign(Error('Resolve the existing paid subscription before assigning a manual plan.'),{status:409});
            const plan = isCustom ? await tx.subscriptionPlan.create({ data: {
                name: customName || 'Custom manual plan', price: 0, duration: 'Custom',
                maxProperties: Math.max(1, parseInt(customMaxProperties, 10) || 1),
                features: JSON.stringify(['Custom manual limits']), status: 'Inactive'
            } }) : await tx.subscriptionPlan.findUnique({ where: { id: planId || '' } });
            if (!plan||(!isCustom&&plan.status!=='Active')) throw Object.assign(new Error('Active plan not found.'), { status: 404 });
            await tx.userSubscription.updateMany({ where: { userId, status: 'ACTIVE' }, data: { status: 'CANCELLED' } });
            const result = await tx.userSubscription.create({ data: {
                userId, planId: plan.id, status: 'ACTIVE', endDate: new Date('9999-12-31T00:00:00.000Z')
            }, include: { plan: true } });
            await tx.user.update({ where: { id: userId }, data: { role: 'OWNER' } });
            await audit.record(tx,req.user,'MANUAL_SUBSCRIPTION_ASSIGNED',userId,{subscriptionId:result.id,planId:plan.id,previousSubscriptionId:current?.id??null,reason:reason?.trim()??'Legacy admin assignment'});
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
   if(current.billingModel||current.payment)throw Object.assign(Error('Paid access cannot be revoked through manual grant management.'),{status:409});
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
  try{const billing=require('../services/billingPeriod.service'),recurring=require('../services/recurringBilling.service');res.json({success:true,data:{enabled:billing.enabled(),recurringPlanIds:await recurring.availablePlanIds()}});}
  catch(e){res.status(503).json({success:false,message:'Billing configuration unavailable.'});}
};
const lifecycleHandler=operation=>async(req,res)=>{try{const service=require('../services/subscriptionLifecycle.service');const data=await service[operation](req.user.id,req.body);res.json({success:true,data});}catch(err){res.status(err.status||500).json({success:false,message:err.status?err.message:'Subscription operation unavailable.'});}};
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
    adminRevokeManual,
    previewPlanChange,
};
