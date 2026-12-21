const {refundDraft,totals,recordRefund}=require('../../src/services/bookingRefund.service');
const draft={amount:'25.50',method:'Cash',reason:'Partial refund',reference:'receipt-1',refundedAt:'2026-12-20',requestId:'test-refund-request-0001'};
test.each(['-5','1.001','12x',0,null])('rejects invalid refund amount %p',amount=>expect(()=>refundDraft({...draft,amount})).toThrow());
test('ledger retains original payment and calculates net collected',()=>{
 expect(totals([{status:'PAID',amount:100,refunds:[{amountMinor:2550}]},{status:'FAILED',amount:500},{status:'REFUNDED',amount:40}])).toEqual({paid:14000,refunded:6550,net:7450});
});
function mockDb(payment,existing=null){
 const tx={$queryRaw:jest.fn().mockResolvedValue([{id:'booking'}]),bookingRefund:{findUnique:jest.fn().mockResolvedValue(existing),create:jest.fn().mockImplementation(({data})=>data)},bookingPayment:{findUnique:jest.fn().mockResolvedValue(payment)}};
 return {tx,db:{bookingPayment:{findFirst:jest.fn().mockResolvedValue({bookingId:'booking'})},$transaction:fn=>fn(tx)}};
}
const payment={bookingId:'booking',status:'PAID',currency:'USD',paidAt:new Date('2026-12-19'),amount:100,refunds:[{amountMinor:7500}]};
test('prevents refund exceeding amount remaining',async()=>{
 const {db,tx}=mockDb(payment);
 await expect(recordRefund(db,'owner','payment',draft)).rejects.toThrow('Refund cannot exceed');
 expect(tx.bookingRefund.create).not.toHaveBeenCalled();
});
test('valid refund is recorded under lock without changing original payment',async()=>{
 const {db,tx}=mockDb(payment);
 const result=await recordRefund(db,'owner','payment',{...draft,amount:'25'});
 expect(result.amountMinor).toBe(2500);
 expect(tx.bookingRefund.create).toHaveBeenCalledTimes(1);
});
test('does not allow cross-owner refund',async()=>{
 const {db,tx}=mockDb(payment);
 db.bookingPayment.findFirst.mockResolvedValue(null);
 await expect(recordRefund(db,'other','payment',draft)).rejects.toThrow('Payment not found');
 expect(tx.bookingRefund.create).not.toHaveBeenCalled();
});
