// Website PR #12 contract: POST /reviews/by-token
// { token, rating, comment, authorName?, sleepRating, locationRating,
//   serviceRating, clearnessRating, roomsRating }
// PATCH /reviews/:id/reply { reply } (owner auth, no captcha).
const mockPrisma = {
    reviewInvite: { findUnique: jest.fn(), updateMany: jest.fn() },
    review: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(async (fn) => fn(mockPrisma)),
};
jest.mock('../../src/config/database', () => mockPrisma);
jest.mock('../../src/services/email.service', () => ({ sendEmail: jest.fn() }));
jest.mock('../../src/controllers/captcha.controller', () => ({
    verifyCaptcha: jest.fn(async () => true),
}));
jest.mock('../../src/services/notification.service', () => ({
    createTypedNotification: jest.fn(async () => {}),
    NOTIFICATION_TYPES: { REVIEW_NEW: 'REVIEW_NEW', REVIEW_REPLY: 'REVIEW_REPLY' },
}));

const { submitVerifiedReview, replyToReview } = require('../../src/controllers/review.controller');

function mockRes() {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
}

const invite = {
    id: 'inv1',
    usedAt: null,
    expiresAt: new Date(Date.now() + 86400000),
    booking: {
        id: 'b1',
        propertyId: 'p1',
        guestName: 'Guest One',
        guestEmail: 'guest@example.com',
        checkout: new Date(),
        property: { id: 'p1', propertyName: 'Lake House', ownerId: 'owner1' },
    },
};

describe('website review contract', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockPrisma.$transaction.mockImplementation(async (fn) => fn(mockPrisma));
        mockPrisma.reviewInvite.findUnique.mockResolvedValue(invite);
        mockPrisma.reviewInvite.updateMany.mockResolvedValue({ count: 1 });
        mockPrisma.review.create.mockImplementation(async ({ data }) => ({ id: 'r1', ...data }));
    });

    test('by-token payload (rating/comment/authorName) creates hidden review', async () => {
        const req = { body: { token: 'tok', rating: 4, comment: 'Great stay', authorName: 'Kabir G',
            sleepRating: 4, locationRating: 4, serviceRating: 4, clearnessRating: 4, roomsRating: 4 } };
        const res = mockRes();
        await submitVerifiedReview(req, res);
        expect(res.status).toHaveBeenCalledWith(201);
        const data = mockPrisma.review.create.mock.calls[0][0].data;
        expect(data).toMatchObject({ text: 'Great stay', authorName: 'Kabir G', isApproved: false, overallRating: 4 });
    });

    test('rating alone fills category ratings; authorName falls back to booking guest', async () => {
        const res = mockRes();
        await submitVerifiedReview({ body: { token: 'tok', rating: 5, comment: 'Nice' } }, res);
        expect(res.status).toHaveBeenCalledWith(201);
        const data = mockPrisma.review.create.mock.calls[0][0].data;
        expect(data).toMatchObject({ sleepRating: 5, roomsRating: 5, authorName: 'Guest One', isApproved: false });
    });

    test('invalid/expired/used token returns non-2xx with message', async () => {
        mockPrisma.reviewInvite.findUnique.mockResolvedValue(null);
        const res = mockRes();
        await submitVerifiedReview({ body: { token: 'bad', rating: 5, comment: 'x' } }, res);
        expect(res.status).toHaveBeenCalledWith(410);
        expect(res.json.mock.calls[0][0].message).toMatch(/invalid, expired, or already used/);
    });

    test('owner reply {reply} without captcha works, ownership enforced', async () => {
        mockPrisma.review.findUnique.mockResolvedValue({
            id: 'r1', propertyId: 'p1', authorId: null,
            property: { id: 'p1', propertyName: 'Lake House', ownerId: 'owner1' },
        });
        mockPrisma.review.update.mockImplementation(async ({ data }) => ({ id: 'r1', ...data, isApproved: true }));
        const res = mockRes();
        await replyToReview({ params: { id: 'r1' }, body: { reply: 'Thanks!' }, user: { id: 'owner1' } }, res);
        expect(res.json.mock.calls[0][0].success).toBe(true);
        expect(mockPrisma.review.update.mock.calls[0][0].data.ownerReply).toBe('Thanks!');

        const res2 = mockRes();
        await replyToReview({ params: { id: 'r1' }, body: { reply: 'Thanks!' }, user: { id: 'other' } }, res2);
        expect(res2.status).toHaveBeenCalledWith(403);
    });
});
