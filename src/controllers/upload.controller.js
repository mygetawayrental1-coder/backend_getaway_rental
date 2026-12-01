const path=require('node:path');
const {deleteLocalFile,getFileUrl,uploadDir}=require('../config/storage');
const {uploadKey,canDeleteUpload}=require('../services/uploadOwnership.service');
function responseFile(req,file){
 const relativePath=path.relative(uploadDir,file.path).replace(/\\/g,'/');
 if(!uploadKey(relativePath))throw new Error('Invalid published file key.');
 return {url:getFileUrl(req,relativePath),key:relativePath,size:file.size,mimetype:file.mimetype,filename:file.filename};
}
// The multipart middleware has already decoded and re-encoded every image.
const uploadFile=async(req,res)=>{
 try{
  if(!req.file)return res.status(400).json({success:false,message:'No file uploaded.'});
  return res.json({success:true,message:'File uploaded successfully.',data:responseFile(req,req.file)});
 }catch(error){return res.status(500).json({success:false,message:'File upload failed.'});}
};
const uploadMultipleFiles=async(req,res)=>{
 try{
  if(!req.files?.length)return res.status(400).json({success:false,message:'No files uploaded.'});
  return res.json({success:true,message:'Files uploaded successfully.',data:req.files.map(file=>responseFile(req,file))});
 }catch(error){return res.status(500).json({success:false,message:'Files upload failed.'});}
};
const deleteFile=async(req,res)=>{
 try{
  // Express has decoded this parameter once. Never decode it again or trust a
  // property/profile URL as evidence of physical storage ownership.
  const key=uploadKey(req.params.key);
  if(!key)return res.status(400).json({success:false,message:'Invalid file key.'});
  if(!canDeleteUpload(req.user,key))return res.status(403).json({success:false,message:'File ownership cannot be verified. You may remove its reference from your listing; contact support for legacy file cleanup.'});
  await deleteLocalFile(key);
  return res.json({success:true,message:'File deleted successfully.'});
 }catch(error){console.error('Delete upload failed:',error.name);return res.status(500).json({success:false,message:'Failed to delete file.'});}
};
module.exports={uploadFile,uploadMultipleFiles,deleteFile};
