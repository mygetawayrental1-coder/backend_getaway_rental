jest.mock('../../src/config/database',()=>({}));
const {calculateStayQuote}=require('../../src/utils/stayAvailability');
test('Friday and Saturday are weekend nights, Sunday is a normal night',()=>{
 const result=calculateStayQuote({checkin:'2026-12-17',checkout:'2026-12-21',nightlyRate:100,weekendRate:150});
 expect(result.nightlyBreakdown.map(n=>n.rate)).toEqual([100,150,150,100]);
 expect(result.subtotal).toBe(500);
});
test('seasonal weekend rates override correctly',()=>{
 const result=calculateStayQuote({checkin:'2026-12-18',checkout:'2026-12-21',nightlyRate:100,weekendRate:150,seasons:[{startDate:'2026-12-18',endDate:'2026-12-20',nightlyRate:200,weekendRate:250}]});
 expect(result.nightlyBreakdown.map(n=>n.rate)).toEqual([250,250,200]);
});
