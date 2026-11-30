const {error}=require('./checkoutPolicy');
const {validateDateRange}=require('../utils/stayAvailability');
function dateOnly(value){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value))throw error(400,'Use valid check-in and check-out calendar dates.');
 const day=value.slice(0,10),d=new Date(day+'T00:00:00.000Z');
 if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==day)throw error(400,'Use valid check-in and check-out calendar dates.');
 if(value.length===10)return d;
 const timestamp=new Date(value);
 if(!Number.isFinite(timestamp.getTime()))throw error(400,'Use valid check-in and check-out calendar dates.');
 return new Date(Date.UTC(timestamp.getUTCFullYear(),timestamp.getUTCMonth(),timestamp.getUTCDate()));
}
function stayDates(checkin,checkout,{optional=false}={}){
 if(optional&&checkin==null&&checkout==null)return null;
 const from=dateOnly(checkin),to=dateOnly(checkout);
 const invalid=validateDateRange(from,to);
 if(invalid)throw error(400,invalid);
 if((to-from)/86400000>366)throw error(400,'A stay cannot exceed 366 nights.');
 return {checkinDate:from,checkoutDate:to};
}
function count(value,label,min=0){
 if(!['number','string'].includes(typeof value)||!/^\d+$/.test(String(value))||!Number.isSafeInteger(Number(value))||Number(value)<min||Number(value)>2147483647)throw error(400,label+' must be a valid whole number.');
 return Number(value);
}
function party(body){
 const split=body.adults!=null||body.children!=null;
 const adults=split?count(body.adults??1,'Adults',1):count(body.guests??1,'Guests',1);
 const children=split?count(body.children??0,'Children'):0;
 const pets=count(body.pets??0,'Pets');
 const guests=adults+children;
 if(guests>2147483647||body.guests!=null&&count(body.guests,'Guests',1)!==guests)throw error(400,'Guest count does not match adults and children.');
 return {adults,children,pets,guests};
}
function capacity(guests,max){if(!Number.isInteger(max)||max<1||guests>max)throw error(400,'This property allows up to '+Math.max(0,max||0)+' guests.');}
function publicConflicts(stay){return {ownerBlocked:!!stay.ownerBlocked,blockedDates:(stay.blockedDates||[]).map(x=>({date:x.date})),bookings:(stay.bookings||[]).map(x=>({checkin:x.checkin,checkout:x.checkout})),acceptedRequests:(stay.acceptedRequests||[]).map(x=>({checkin:x.checkin,checkout:x.checkout})),icalEvents:(stay.icalEvents||[]).map(x=>({dtStart:x.dtStart,dtEnd:x.dtEnd}))};}
function stayLimits(from,to,property){
 const nights=(to-from)/86400000;
 const min=property.minNights??1,max=property.maxNights;
 if(nights<min)throw error(400,'This property requires at least '+min+' nights.');
 if(max!=null&&max>0&&nights>max)throw error(400,'This property allows at most '+max+' nights.');
}
module.exports={stayDates,party,capacity,publicConflicts,stayLimits};
