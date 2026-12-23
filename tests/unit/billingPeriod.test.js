const {interval,periodEnd,newTerms,unusedCreditMinor,isCurrent,previewChange}=require('../../src/services/billingPeriod.service');
const date=s=>new Date(s);
const plan={id:'gold',duration:'Monthly',price:100,status:'Active'};
describe('V2.1 billing period foundation',()=>{
  test.each([
    ['2026-01-31T12:34:56Z','MONTH','2026-02-28T12:34:56.000Z'],
    ['2028-01-31T00:00:00Z','MONTH','2028-02-29T00:00:00.000Z'],
    ['2028-02-29T00:00:00Z','YEAR','2029-02-28T00:00:00.000Z'],
    ['2026-12-31T00:00:00Z','MONTH','2027-01-31T00:00:00.000Z'],
    ['2026-03-08T07:00:00Z','MONTH','2026-04-08T07:00:00.000Z'],
  ])('calendar periods: %s %s',(start,unit,end)=>expect(periodEnd(date(start),unit).toISOString()).toBe(end));
  test('invalid interval and invalid date fail closed',()=>{
    expect(()=>interval('Custom')).toThrow();
    expect(()=>periodEnd(null,'MONTH')).toThrow();
    expect(()=>periodEnd('bad','MONTH')).toThrow();
    expect(()=>periodEnd(date('2026-01-01'),'DAY')).toThrow();
  });
  test('prepaid terms start at activation and never authorize recurring payment',()=>{
    const start=date('2026-11-29T20:00:00Z');
    expect(newTerms(plan,2900,start)).toEqual({billingModel:'PREPAID',billingInterval:'MONTH',billingPaidMinor:2900,startDate:start,endDate:date('2026-12-29T20:00:00Z'),autoRenew:false});
    expect(()=>newTerms(plan,-1,start)).toThrow();
  });
  test('old benefits are preserved; prepaid access ends exactly at the boundary',()=>{
    const start=date('2026-04-01'),sub={status:'ACTIVE',...newTerms(plan,2900,start)};
    expect(isCurrent(sub,date('2026-04-30T23:59:59.999Z'))).toBe(true);
    expect(isCurrent(sub,date('2026-05-01'))).toBe(false);
    expect(isCurrent({status:'ACTIVE',endDate:date('9999-12-31')},date('2027-01-01'))).toBe(true);
    expect(isCurrent({...sub,status:'CANCELLED'},start)).toBe(false);
  });
  test('proration uses actual discounted amount, floors fractional cents, caps credit and does not refund',()=>{
    const start=date('2026-04-01'),sub={status:'ACTIVE',planId:'old',...newTerms(plan,2901,start)};
    expect(unusedCreditMinor(sub,date('2026-04-16'))).toBe(1450);
    expect(unusedCreditMinor(sub,date('2026-03-01'))).toBe(2901);
    expect(unusedCreditMinor(sub,date('2026-05-01'))).toBe(0);
    const q=previewChange(sub,{...plan,price:10},date('2026-04-16'));
    expect(q).toMatchObject({available:false,priceMinor:1000,creditMinor:1000,amountMinor:0,requiresEntitlementReview:true});
  });
  test('legacy accounts cannot be converted or credited without a policy',()=>{
    expect(previewChange({status:'ACTIVE'},plan)).toMatchObject({kind:'LEGACY_REVIEW',available:false});
  });
  test('same-plan prepaid renewal is available; cross-period transition remains unavailable',()=>{
    const start=date('2026-04-01'),sub={status:'ACTIVE',planId:'gold',...newTerms(plan,10000,start)};
    expect(previewChange(sub,plan,start)).toMatchObject({kind:'RENEWAL',available:true,action:'RENEW'});
    expect(previewChange(sub,{...plan,id:'yearly',duration:'Yearly'},start)).toMatchObject({kind:'INTERVAL_CHANGE',available:false});
    expect(()=>previewChange(sub,{...plan,status:'Inactive'},start)).toThrow();
  });
});
