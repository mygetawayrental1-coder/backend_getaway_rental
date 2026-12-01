const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const assert=require('node:assert/strict');
const sharp=require('sharp');
const {validateAndPublishPropertyImages}=require('../src/services/propertyImageUpload.service');
(async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'mgr-image-ci-'));
 try{
  const incoming=path.join(root,'.incoming');await fs.mkdir(incoming);
  async function staged(filename,bytes){const filePath=path.join(incoming,filename);await fs.writeFile(filePath,bytes);return {filename,path:filePath,size:bytes.length};}
  const png=await sharp({create:{width:24,height:24,channels:3,background:'orange'}}).png().toBuffer();
  const good=await staged('good.png',png);
  await validateAndPublishPropertyImages([good],root,'general');
  assert.equal((await sharp(good.path).metadata()).format,'png');
  const fake=await staged('fake.png',Buffer.from('not an image'));
  await assert.rejects(validateAndPublishPropertyImages([fake],root,'general'));
  await assert.rejects(fs.stat(fake.path));
  const mismatch=await staged('mismatch.jpg',png);
  await assert.rejects(validateAndPublishPropertyImages([mismatch],root,'general'));
  await assert.rejects(fs.stat(mismatch.path));
  console.log('Real decoder: valid image accepted, invalid and mismatched contents rejected and cleaned.');
 }finally{await fs.rm(root,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
