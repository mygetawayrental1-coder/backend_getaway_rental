const {accountPrefix,uploadKey,canDeleteUpload}=require('../../src/services/uploadOwnership.service');
const a={id:'owner-a',role:'OWNER'},b={id:'owner-b',role:'OWNER'};
test('physical file deletion requires a server-assigned namespace, not a matching basename or profile URL',()=>{
 const key=accountPrefix(a.id)+'/general/photo.jpg';
 expect(uploadKey(key)).toBe(key);expect(canDeleteUpload(a,key)).toBe(true);expect(canDeleteUpload({...b,profilePic:'/uploads/'+key},key)).toBe(false);
 expect(canDeleteUpload(a,'general/photo.jpg')).toBe(false);expect(canDeleteUpload({id:'admin',role:'ADMIN'},'general/photo.jpg')).toBe(true);
 for(const invalid of ['../photo.jpg','/general/photo.jpg','general/../photo.jpg','general//photo.jpg','general/%2e%2e/photo.jpg','.incoming/photo.jpg','general/photo.jpg?x=1','general/photo.svg']){expect(uploadKey(invalid)).toBeNull();expect(canDeleteUpload(a,invalid)).toBe(false);}
});

test('maximum supported nested upload folder remains a valid owned key',()=>{const key=accountPrefix(a.id)+'/'+Array(8).fill('x'.repeat(64)).join('/')+'/photo.jpg';expect(uploadKey(key)).toBe(key);expect(canDeleteUpload(a,key)).toBe(true);});
