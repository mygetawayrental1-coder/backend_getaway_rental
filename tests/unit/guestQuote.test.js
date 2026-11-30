const {estimateFees,money}=require('../../src/services/guestQuote.service');
test('server derives all estimate fees from stored active definitions, not client totals',()=>{
 const result=estimateFees(200,[{calcType:'percent',value:5},{calcType:'flat',value:12.34},{calcType:'flat',value:100,isActive:false}],JSON.stringify({cleaning:'25.50',inactive:900,other:500,invalid:'5xyz'}),[{name:'cleaning',section:'pricing',isActive:true},{name:'inactive',section:'pricing',isActive:false},{name:'other',section:'basic'},{name:'invalid',section:'pricing'}]);
 expect(result).toEqual({serviceFee:22.34,dynamicFees:25.5,total:247.84});
});
test.each(['-5','NaN','12x',null,true,Infinity])('reject invalid monetary field %p',value=>expect(money(value)).toBe(0));
