const {stayDates,party,capacity,publicConflicts}=require('../../src/services/guestBookingValidation.service');
test.each(['2030-02-30','2030-13-01','2030-01-01T99:00:00Z',123])('reject invalid date %p',d=>expect(()=>stayDates(d,'2030-03-05')).toThrow());
test('reject partial, reversed and overlong ranges',()=>{expect(()=>stayDates('2090-01-01',null,{optional:true})).toThrow();expect(()=>stayDates('2090-01-02','2090-01-01')).toThrow();expect(()=>stayDates('2090-01-01','2092-01-01')).toThrow();expect(stayDates('2090-01-01','2090-01-02').checkoutDate.toISOString()).toBe('2090-01-02T00:00:00.000Z')});
test.each([-1,0,'2x',1.5,true])('reject invalid count %p',guests=>expect(()=>party({guests})).toThrow());
test('valid party and capacity',()=>{expect(party({adults:2,children:1,guests:3})).toEqual({adults:2,children:1,pets:0,guests:3});expect(()=>party({adults:2,children:1,guests:2})).toThrow();expect(()=>capacity(3,2)).toThrow()});
test('public conflicts never reveal other guests or calendar notes',()=>{const result=publicConflicts({bookings:[{id:'secret',guestName:'private',checkin:'a',checkout:'b'}],blockedDates:[{date:'a',note:'private'}]});expect(result.bookings).toEqual([{checkin:'a',checkout:'b'}]);expect(result.blockedDates).toEqual([{date:'a'}])});

test('existing ISO timestamp clients retain UTC day normalization',()=>expect(stayDates('2090-01-01T12:00:00Z','2090-01-02T12:00:00Z').checkinDate.toISOString()).toBe('2090-01-01T00:00:00.000Z'));
