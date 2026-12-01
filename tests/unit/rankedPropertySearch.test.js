const {rankedPage}=require('../../src/services/rankedPropertySearch.service');
test('ranked matches precede unranked results across pages, with stable filter-aware ordering',async()=>{
 const all=[{id:'a',propertyId:'pa'},{id:'b',propertyId:'pb'},{id:'c',propertyId:'pc'},{id:'d',propertyId:'pd'}];
 const db={property:{count:jest.fn().mockResolvedValue(4),findMany:jest.fn(async q=>{const cond=q.where.AND?.[1];if(q.select)return all.filter(p=>cond.OR[0].id.in.includes(p.id)||cond.OR[1].propertyId.in.includes(p.propertyId));if(cond?.id?.in)return all.filter(p=>cond.id.in.includes(p.id));const rows=cond?.NOT?all.filter(p=>!cond.NOT.id.in.includes(p.id)):all;return rows.slice(q.skip||0,(q.skip||0)+q.take)})}};
 const options={where:{status:'Active'},orderBy:{createdAt:'desc'},include:{},ranking:['pd','c','missing']};
 expect((await rankedPage(db,{...options,pagination:{skip:0,take:2}}))[0].map(p=>p.id)).toEqual(['d','c']);
 expect((await rankedPage(db,{...options,pagination:{skip:2,take:2}}))[0].map(p=>p.id)).toEqual(['a','b']);
 expect((await rankedPage(db,{...options,pagination:{skip:1,take:2}}))[0].map(p=>p.id)).toEqual(['c','a']);
 expect(db.property.findMany.mock.calls.every(([q])=>q.where.status==='Active'||q.where.AND[0].status==='Active')).toBe(true);
});
