const {imageFormat}=require('../../src/services/propertyImageUpload.service');
test.each([['a.jpg','jpeg'],['a.png','png'],['a.gif','gif'],['a.webp','webp']])('validates actual image format %s',(filename,format)=>expect(imageFormat(filename,{format,width:100,height:100})).toBe(format));
test.each([['a.jpg','png'],['a.jpg','svg'],['a.exe','jpeg']])('rejects mismatched or unsupported image formats %s',(filename,format)=>expect(()=>imageFormat(filename,{format,width:100,height:100})).toThrow());
test('rejects decompression-size abuse',()=>expect(()=>imageFormat('a.png',{format:'png',width:10000,height:10000})).toThrow());
