const {validatePlan}=require('../../src/services/adminPlanValidation.service');
const plan={name:'Starter',price:20,duration:'Monthly',maxProperties:1};
test('valid plan is accepted',()=>expect(()=>validatePlan(plan)).not.toThrow());
test.each([{maxProperties:'2abc'},{maxProperties:0},{maxProperties:1.2},{price:-1},{price:'abc'},{specialPrice:25},{status:'unknown'},{maxPhotos:-2},{features:{}}])('rejects invalid plan field %p',change=>expect(()=>validatePlan({...plan,...change})).toThrow());
test('partial update validates against current price',()=>expect(()=>validatePlan({specialPrice:25},plan)).toThrow());
