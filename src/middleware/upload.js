const { upload,uploadDir,ownedUploadSubfolder } = require('../config/storage');
const {validateAndPublishPropertyImages,cleanupFiles}=require('../services/propertyImageUpload.service');

// Stage every image path (including general uploads and profile photos). All
// clients retain the same response shape and multipart field names.
const uploadMultipleBase=upload.fields([{name:'files',maxCount:50},{name:'images',maxCount:50}]);
function validatedUpload(parser){
 return (req,res,next)=>{
  req.propertyImageUpload=true;
  parser(req,res,async err=>{
   if(err)return next(err);
   if(req.files&&!Array.isArray(req.files))req.files=[...(req.files.files||[]),...(req.files.images||[])];
   const files=req.file?[req.file]:(req.files||[]);
   try{if(files.length)await validateAndPublishPropertyImages(files,uploadDir,ownedUploadSubfolder(req));}
   catch(error){return next(error);}
   res.once('finish',()=>{if(res.statusCode>=400&&!req.propertyImagesCommitted)void cleanupFiles(files);});
   next();
  });
 };
}
const uploadSingle=validatedUpload(upload.single('file'));
const uploadMultiple=validatedUpload(uploadMultipleBase);
const uploadPropertyImages=uploadMultiple;
const uploadProfileImage=validatedUpload(upload.single('profilePic'));

// Handle upload errors
const handleUploadError = (err, req, res, next) => {
    if (err) {
        if(err.status===400||err.status===503)return res.status(err.status).json({success:false,message:err.message});
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({
                success: false,
                message: 'File size exceeds 10MB limit.',
            });
        }
        if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
            return res.status(400).json({
                success: false,
                message: 'Too many files in one upload (max 50 per request).',
            });
        }
        if (
            err.message === 'Only image files are allowed!' ||
            String(err.message || '').startsWith('Only image files are allowed')
        ) {
            return res.status(400).json({
                success: false,
                message: err.message,
            });
        }
        return res.status(500).json({
            success: false,
            message: 'File upload failed.',
        });
    }
    next();
};

module.exports = {
    uploadSingle,
    uploadMultiple,
    uploadPropertyImages,
    uploadProfileImage,
    handleUploadError,
};
