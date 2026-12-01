const {validatePlan}=require('../../src/services/adminPlanValidation.service');
const plan={name:'Starter',price:20,duration:'Monthly',maxProperties:1};
test('valid plan is accepted',()=>expect(()=>validatePlan(plan)).not.toThrow());
test.each([{maxProperties:'2abc'},{maxProperties:0},{maxProperties:1.2},{price:-1},{price:'abc'},{specialPrice:25},{status:'unknown'},{maxPhotos:-2},{features:{}}])('rejects invalid plan field %p',change=>expect(()=>validatePlan({...plan,...change})).toThrow());
test('partial update validates against current price',()=>expect(()=>validatePlan({specialPrice:25},plan)).toThrow());

test.each(['Quarterly','Custom','Annual','Weekly'])('rejects new catalog duration %s',duration=>expect(()=>validatePlan({...plan,duration})).toThrow());
test.each(['Monthly','Yearly'])('accepts catalog duration %s',duration=>expect(()=>validatePlan({...plan,duration})).not.toThrow());
test('keeps unchanged historical duration but rejects unsupported activation or change',()=>{const old={...plan,duration:'Quarterly',status:'Inactive'};expect(()=>validatePlan({name:'Old plan',duration:'Quarterly'},old)).not.toThrow();expect(()=>validatePlan({status:'Active'},old)).toThrow();expect(()=>validatePlan({duration:'Custom'},old)).toThrow()});
test('custom manual assignment remains supported only through explicit internal validation',()=>expect(()=>validatePlan({...plan,duration:'Custom',price:0},null,{manualCustom:true})).not.toThrow());
