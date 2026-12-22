jest.mock('../../src/config/database', () => ({}));
jest.mock('../../src/services/email.service', () => ({ sendEmail: jest.fn() }));

const { sendEmail } = require('../../src/services/email.service');
const {
    hashToken,
    sendReviewInviteForBooking,
} = require('../../src/services/reviewInvite.service');

const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
const future = new Date(Date.now() + 24 * 60 * 60 * 1000);

function fakeDb({ invite = null, review = null } = {}) {
    return {
        reviewInvite: {
            findUnique: jest.fn(async () => invite),
            create: jest.fn(async ({ data }) => ({ id: 'inv1', ...data })),
            update: jest.fn(async () => ({})),
            delete: jest.fn(async () => ({})),
        },
        review: { findUnique: jest.fn(async () => review) },
    };
}

const booking = {
    id: 'b1',
    status: 'CONFIRMED',
    checkout: past,
    guestName: 'Guest One',
    guestEmail: 'guest@example.com',
    property: { propertyName: 'Lake House' },
};

describe('verified review invites', () => {
    beforeEach(() => sendEmail.mockReset().mockResolvedValue({}));

    test('sends one-time link after checkout, storing only the hash', async () => {
        const db = fakeDb();
        const result = await sendReviewInviteForBooking(booking, db);
        expect(result.sent).toBe(true);
        const created = db.reviewInvite.create.mock.calls[0][0].data;
        expect(created.bookingId).toBe('b1');
        const html = sendEmail.mock.calls[0][0].html;
        const token = html.match(/token=([a-f0-9]{64})/)[1];
        expect(created.tokenHash).toBe(hashToken(token));
        expect(created.tokenHash).not.toBe(token);
        expect(db.reviewInvite.update).toHaveBeenCalled();
    });

    test('does not send before checkout or for unconfirmed bookings', async () => {
        const db = fakeDb();
        expect((await sendReviewInviteForBooking({ ...booking, checkout: future }, db)).sent).toBe(false);
        expect((await sendReviewInviteForBooking({ ...booking, status: 'PENDING' }, db)).sent).toBe(false);
        expect(sendEmail).not.toHaveBeenCalled();
    });

    test('dedupes when invite or review already exists', async () => {
        expect((await sendReviewInviteForBooking(booking, fakeDb({ invite: { id: 'x' } }))).sent).toBe(false);
        expect((await sendReviewInviteForBooking(booking, fakeDb({ review: { id: 'r' } }))).sent).toBe(false);
        expect(sendEmail).not.toHaveBeenCalled();
    });

    test('email failure removes invite so worker can retry', async () => {
        sendEmail.mockRejectedValue(new Error('brevo down'));
        const db = fakeDb();
        await expect(sendReviewInviteForBooking(booking, db)).rejects.toThrow('brevo down');
        expect(db.reviewInvite.delete).toHaveBeenCalledWith({ where: { id: 'inv1' } });
    });
});
