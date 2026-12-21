const {validateValues,optionsOf}=require('../../src/services/listingFields.service');
const definitions=[
 {name:'parking',label:'Parking',type:'boolean',required:true,isActive:true},
 {name:'depth',label:'Depth',type:'number',isActive:true},
 {name:'view',label:'View',type:'select',options:'["Lake","Ocean"]',isActive:true},
 {name:'old',label:'Retired',type:'text',isActive:false}
];
test('validates values, preserves retired data, ignores unknown keys',()=>{
 expect({...validateValues(definitions,{parking:false,depth:'2.5',view:'Lake',old:'changed',unknown:'no'},{old:'original'})}).toEqual({parking:false,depth:2.5,view:'Lake',old:'original'});
});
test.each([{parking:'false'},{depth:'NaN',parking:true},{view:'Other',parking:true},{}])('rejects invalid or missing required values %j',incoming=>{
 expect(()=>validateValues(definitions,incoming,null)).toThrow();
});
test('deduplicates and validates options',()=>{expect(optionsOf('[" Lake ","Lake","Ocean"]')).toEqual(['Lake','Ocean']);expect(()=>optionsOf('{}')).toThrow();});
