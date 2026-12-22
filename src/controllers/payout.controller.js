const prisma = require('../config/database');
const { getPagination, formatPaginatedResponse } = require('../utils/helpers');
const {recordRefund,totals,withBookingLock,minorAmount}=require('../services/bookingRefund.service');
const {error: ledgerError}=require('../services/checkoutPolicy');

function roundMoney(n) {
    return Math.round((n || 0) * 100) / 100;
}

const getEarningsSummary = async (req, res) => {
    try {
        const ownerId = req.user.id;
        
        const acceptedStatuses = ['CONFIRMED', 'ONGOING', 'COMPLETED'];
        
        const bookings=await prisma.booking.findMany({where:{property:{ownerId},OR:[{status:{in:acceptedStatuses}},{status:'CANCELLED',payments:{some:{status:{in:['PAID','REFUNDED']}}}}]},select:{status:true,totalAmount:true,payments:{include:{refunds:true}}}});
        let totalExpected=0,totalCollected=0,totalRefunded=0,pendingCollection=0;
        // Real monthly earnings from the payment notebook: payments by paidAt,
        // minus refunds by refundedAt, in minor units.
        const now=new Date();
        const monthStart=(offset)=>new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()+offset,1));
        const thisStart=monthStart(0),nextStart=monthStart(1),lastStart=monthStart(-1);
        let thisMonthMinor=0,lastMonthMinor=0;
        const addMonthly=(date,minor)=>{const t=new Date(date).getTime();if(t>=thisStart&&t<nextStart)thisMonthMinor+=minor;else if(t>=lastStart&&t<thisStart)lastMonthMinor+=minor;};
        for(const booking of bookings){
            const t=totals(booking.payments);
            totalCollected+=t.paid;totalRefunded+=t.refunded;
            if(acceptedStatuses.includes(booking.status)){const expected=Math.round(booking.totalAmount*100);totalExpected+=expected;pendingCollection+=Math.max(0,expected-t.net);}
            for(const payment of booking.payments){
                if(payment.status==='PAID'||payment.status==='REFUNDED')addMonthly(payment.paidAt||payment.createdAt,Math.round(payment.amount*100));
                for(const refund of payment.refunds||[])addMonthly(refund.refundedAt,-refund.amountMinor);
                if(payment.status==='REFUNDED'&&!(payment.refunds||[]).length)addMonthly(payment.refundedAt||payment.paidAt||payment.createdAt,-Math.round(payment.amount*100));
            }
        }
        totalExpected/=100;totalCollected/=100;totalRefunded/=100;pendingCollection/=100;
        res.json({
            success: true,
            data: {
                totalEarnings: totalExpected,      
                paidOut: totalCollected-totalRefunded,
                totalCollected,totalRefunded,           
                pendingPayouts: pendingCollection, 
                thisMonthEarnings: thisMonthMinor/100,
                lastMonthEarnings: lastMonthMinor/100,
                availableForPayout: 0
            }
        });
    } catch (error) {
        console.error('Get payments summary error:', error);
        res.status(500).json({ success: false, message: 'Failed to load payments summary.' });
    }
};

const getPayoutHistory = async (req, res) => {
    try {
        const { page, limit } = req.query;
        const pagination = getPagination(page, limit);

        const where = {
            property: { ownerId: req.user.id },
            OR:[{status:{in:['CONFIRMED','ONGOING','COMPLETED']}},{status:'CANCELLED',payments:{some:{status:{in:['PAID','REFUNDED']}}}}]
        };

        const [rows, total] = await Promise.all([
            prisma.booking.findMany({
                where,
                skip: pagination.skip,
                take: pagination.take,
                orderBy: { createdAt: 'desc' },
                include: {
                    property: { select: { propertyName: true } },
                    payments: {
                        orderBy: { createdAt: 'asc' },include:{refunds:{orderBy:{createdAt:'asc'}}}
                    }
                }
            }),
            prisma.booking.count({ where }),
        ]);

        const formattedRows = rows.map(b => {
            const payments = b.payments || [];
            const t=totals(payments);
            const totalPaid=t.net/100;
            const status=t.refunded>0?(t.net===0?'REFUNDED':'PARTIALLY_REFUNDED'):totalPaid>=b.totalAmount?'PAID':totalPaid>0?'PARTIAL':'PENDING';
            
            return {
                id: b.id, 
                amount: b.totalAmount,
                currency: payments.length > 0 ? payments[0].currency : 'USD',
                status: status, 
                method: payments.length > 0 ? payments[payments.length - 1].paymentMethod : 'Offline',
                requestedAt: b.createdAt,
                paidAt: payments.length > 0 ? payments[payments.length - 1].paidAt : null,
                propertyName: b.property.propertyName,
                guestEmail: b.guestEmail,
                totalPaid, grossPaid:t.paid/100, totalRefunded:t.refunded/100, bookingStatus:b.status,
                payments
            };
        });

        res.json({
            success: true,
            ...formatPaginatedResponse(formattedRows, total, pagination.page, pagination.limit),
        });
    } catch (error) {
        console.error('Get booking payments history error:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch payments history.' });
    }
};

const logPayment = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { amount, paymentMethod, paidAt } = req.body;
        const ownerId = req.user.id;

        const parsedAmount=minorAmount(amount)/100;
        const date=paidAt?new Date(paidAt):new Date();
        if(!Number.isFinite(date.getTime()))throw ledgerError(400,'Invalid payment date.');
        const {booking,payment,allPayments,totalPaid,balance,hasRefund}=await withBookingLock(prisma,bookingId,ownerId,async tx=>{
            const booking=await tx.booking.findUnique({where:{id:bookingId},include:{property:true,payments:{include:{refunds:true}}}});
            if(!['CONFIRMED','ONGOING','COMPLETED'].includes(booking.status))throw ledgerError(409,'Only accepted bookings can receive new payment records.');
            const t=totals(booking.payments);
            const remaining=Math.round(booking.totalAmount*100)-t.net;
            if(Math.round(parsedAmount*100)>remaining)throw ledgerError(400,'Amount cannot exceed remaining balance.');
            const payment=await tx.bookingPayment.create({data:{bookingId,amount:parsedAmount,status:'PAID',paymentMethod:paymentMethod||'Offline',paidAt:date}});
            const allPayments=[...booking.payments.filter(p=>p.status==='PAID'),payment];
            const totalPaid=(t.net+Math.round(parsedAmount*100))/100;
            return {booking,payment,allPayments,totalPaid,balance:roundMoney(booking.totalAmount-totalPaid),hasRefund:t.refunded>0};
        });

        if (booking.guestEmail) {
            const { sendPaymentConfirmationEmail, sendInvoiceEmail } = require('../services/email.service');
            try {
                await sendPaymentConfirmationEmail(booking.guestEmail, booking, payment, totalPaid, balance);
                if (balance <= 0 && !hasRefund) {
                    await sendInvoiceEmail(booking.guestEmail, booking, allPayments);
                }
            } catch (err) {
                console.error('Failed to send payment email', err);
            }
        }

        res.json({
            success: true,
            message: 'Payment logged successfully.',
            data: payment
        });
    } catch (error) {
        console.error('Log payment error:', error);
        res.status(error.status||500).json({ success: false, message: error.status?error.message:'Failed to log payment.' });
    }
};

const deletePayment = async (req, res) => {
    try {
        const { paymentId } = req.params;
        const ownerId = req.user.id;

        const payment = await prisma.bookingPayment.findUnique({
            where: { id: paymentId },
            include: { booking: { include: { property: true } } }
        });

        if (!payment || payment.booking.property.ownerId !== ownerId) {
            return res.status(404).json({ success: false, message: 'Payment not found or access denied.' });
        }

        await withBookingLock(prisma,payment.bookingId,ownerId,async tx=>{
            const current=await tx.bookingPayment.findUnique({where:{id:paymentId},include:{refunds:true}});
            if(!current)throw ledgerError(404,'Payment not found.');
            if(current.refunds.length||current.status==='REFUNDED')throw ledgerError(409,'A payment with refund history cannot be removed.');
            await tx.bookingPayment.delete({where:{id:paymentId}});
        });

        res.json({ success: true, message: 'Payment deleted successfully.' });
    } catch (error) {
        console.error('Delete payment error:', error);
        res.status(error.status||500).json({ success: false, message: error.status?error.message:'Failed to delete payment.' });
    }
};

const logRefund=async(req,res)=>{
 try{
  const refund=await recordRefund(prisma,req.user.id,req.params.paymentId,req.body);
  res.json({success:true,data:refund,message:'Refund recorded. No money was transferred by this application.'});
 }catch(e){res.status(e.status||500).json({success:false,message:e.status?e.message:'Could not record refund. Try again with the same request.'});}
};

module.exports = {
    getEarningsSummary,
    getPayoutHistory,
    logPayment,
    logRefund,
    deletePayment,
};

