jest.mock('../../src/config/database',()=>({
  payment:{count:jest.fn(),findMany:jest.fn()},
  recurringSale:{count:jest.fn(),findMany:jest.fn()},
  userSubscription:{count:jest.fn(),findMany:jest.fn()},
  $transaction:jest.fn(async tasks=>Promise.all(tasks))
}));
const prisma=require('../../src/config/database');
const {history}=require('../../src/services/ownerBillingHistory.service');
beforeEach(()=>jest.clearAllMocks());
test('payment history is scoped to the authenticated owner and hides invalid retained amounts',async()=>{
  prisma.payment.count.mockResolvedValue(1);
  prisma.payment.findMany.mockResolvedValue([{id:'p',amount:10,currency:'USD',status:'paid',paypalPaymentId:'capture',retainedMinor:1100}]);
  const result=await history('owner',{kind:'orders',limit:'1'});
  expect(prisma.payment.count).toHaveBeenCalledWith({where:{userId:'owner',type:'subscription'}});
  expect(prisma.payment.findMany).toHaveBeenCalledWith(expect.objectContaining({where:{userId:'owner',type:'subscription'},take:1,skip:0}));
  expect(result.rows[0]).toMatchObject({amountMinor:1000,retainedMinor:null,receiptAvailable:true});
});
test('invalid recurring amounts do not generate verified receipts',async()=>{
  prisma.recurringSale.count.mockResolvedValue(1);
  prisma.recurringSale.findMany.mockResolvedValue([{id:'sale',amountMinor:-1,status:'COMPLETED',agreement:{plan:{name:'Plan'}}}]);
  const result=await history('owner',{kind:'sales'});
  expect(prisma.recurringSale.findMany).toHaveBeenCalledWith(expect.objectContaining({where:{agreement:{userId:'owner'}}}));
  expect(result.rows[0]).toMatchObject({receiptAvailable:false,reference:null,retainedMinor:null});
});
test.each([{page:'0'},{limit:'51'},{page:['1','2']},{kind:'invalid'}])('rejects invalid history query %p',async query=>{
  await expect(history('owner',query)).rejects.toMatchObject({status:400});
  expect(prisma.$transaction).not.toHaveBeenCalled();
});
