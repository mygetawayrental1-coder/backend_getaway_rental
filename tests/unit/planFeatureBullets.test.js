const {buildPlanFeatureBullets,serializePlanForApi}=require('../../src/utils/listingLinks');
test.each(['null','{}','123','"text"','bad JSON'])('invalid custom feature shape %s does not break the pricing catalog',features=>{
  expect(buildPlanFeatureBullets({maxProperties:3,features})).toContain('Booking Management');
});
test('structured listing limit takes precedence over legacy standalone listing counts',()=>{
  const plan=serializePlanForApi({maxProperties:3,features:JSON.stringify(['1 property listing','Up to 5 listings','20 properties','Priority support',null,{},'Booking Management'])});
  expect(plan.maxProperties).toBe(3);
  expect(plan.features).toContain('Priority support');
  expect(plan.features).not.toContain('Up to 5 listings');
  expect(plan.features).not.toContain('1 property listing');
  expect(plan.features).not.toContain('20 properties');
  expect(plan.features).not.toContain('[object Object]');
  expect(plan.features.filter(x=>x==='Booking Management')).toHaveLength(1);
});
