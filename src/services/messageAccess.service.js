// A supplied email is contact information, never evidence of account ownership.
function normalizeEmail(email){return typeof email==='string'&&email.trim()?email.trim().toLowerCase():null;}
function isConversationGuest(user,conversation){return !!(user?.id&&conversation?.guestId&&conversation.guestId===user.id);}
function existingConversationWhere(propertyId,ownerId,user){return user?.id?{propertyId,ownerId,guestId:user.id}:null;}
function bookingLinkAllowed(user,booking,propertyId){return !!(user?.id&&booking&&booking.propertyId===propertyId&&booking.guestClerkId===user.id);}
function senderEmailFor(user,supplied){return normalizeEmail(user?user.email:supplied);}
module.exports={isConversationGuest,existingConversationWhere,bookingLinkAllowed,senderEmailFor};
