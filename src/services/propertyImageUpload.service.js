const path=require('node:path');
const fs=require('node:fs/promises');
const {error}=require('./checkoutPolicy');
const formats={'.jpg':'jpeg','.jpeg':'jpeg','.png':'png','.gif':'gif','.webp':'webp'};
function imageFormat(filename,metadata){
 const ext=path.extname(filename).toLowerCase();
 const format=formats[ext];
 if(!format||metadata.format!==format||!metadata.width||!metadata.height||metadata.width*metadata.height>25000000)throw error(400,'Invalid image content or image dimensions.');
 return format;
}
async function cleanupFiles(files){await Promise.all(files.map(file=>file.path&&fs.unlink(file.path).catch(()=>{})));}
async function validateAndPublishPropertyImages(files,root,subfolder){
 if(!files.length)return;
 let sharp;
 try{sharp=require('sharp');}catch{await cleanupFiles(files);throw error(503,'Image verification is temporarily unavailable. Try again later.');}
 const target=path.resolve(root,subfolder),base=path.resolve(root);
 const generated=[];
 try{
  if(!target.startsWith(base+path.sep))throw error(400,'Invalid upload folder.');
  await fs.mkdir(target,{recursive:true});
  for(const file of files){
   if(file.size>10*1024*1024)throw error(400,'Image exceeds the 10 MB limit.');
   const image=sharp(file.path,{animated:true,limitInputPixels:25000000,failOn:'error'});
   const format=imageFormat(file.filename,await image.metadata());
   const safe=path.join(path.dirname(file.path),file.filename+'.verified');
   generated.push(safe);
   // Re-encode the full image; reject corrupt files and strip arbitrary metadata.
   const pipeline=format==='gif'||format==='webp'?image:image.rotate();
   await pipeline.toFormat(format).toFile(safe);
   const stat=await fs.stat(safe);
   if(stat.size>10*1024*1024)throw error(400,'Processed image exceeds the 10 MB limit.');
   await fs.unlink(file.path);
   await fs.rename(safe,path.join(target,file.filename));
   file.path=path.join(target,file.filename);
   file.size=stat.size;
  }
 }catch(err){
  await cleanupFiles(files);
  await Promise.all(generated.map(p=>fs.unlink(p).catch(()=>{})));
  if(err.status)throw err;
  throw error(400,'One or more files are not valid supported images.');
 }
}
module.exports={imageFormat,cleanupFiles,validateAndPublishPropertyImages};
