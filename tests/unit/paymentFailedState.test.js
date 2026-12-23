// paymentFailedState: an old failure must not flag an owner who has since
// been put on a healthy plan (manual grant / later paid), while a renewal
// failure during the current paid term stays visible.
jest.mock('../../src/config/database', () => ({}));

const { paymentFailedState } = require('../../src/services/subscriptionLifecycle.service');

const JAN = new Date('2026-01-10T00:00:00Z');
const FEB = new Date('2026-02-10T00:00:00Z');
const MAR = new Date('2026-03-10T00:00:00Z');

function fakeDb({ failedPayment = null, failedSale = null, failedTerm = null, paid = null, sale = null, laterTerm = null } = {}) {
  return {
    payment: {
      findFirst: jest.fn(async ({ where }) => (where.status === 'failed' ? failedPayment : paid)),
    },
    recurringSale: {
      findFirst: jest.fn(async ({ where }) => (Array.isArray(where.status?.in) ? failedSale : sale)),
    },
    userSubscription: {
      // failedTerm query has no startDate; the later-active-term query does.
      findFirst: jest.fn(async ({ where }) => (where.startDate ? laterTerm : failedTerm)),
    },
  };
}

const failedCheckout = { id: 'p1', amount: 399, currency: 'USD', updatedAt: JAN, subscriptionId: 'old-sub' };

test('manual grant after an old failure: not flagged (Annual Pro case)', async () => {
  const current = { id: 'manual-sub', status: 'ACTIVE', billingModel: 'MANUAL', startDate: FEB, endDate: new Date('2027-02-10T00:00:00Z') };
  const state = await paymentFailedState('u1', current, fakeDb({ failedPayment: failedCheckout }));
  expect(state.failed).toBe(false);
  expect(state.payment_failed).toBe(false);
  expect(state.latest).toBeNull();
  expect(state.message).toBeNull();
});

test('later active term found in DB clears even when current not passed', async () => {
  const db = fakeDb({ failedPayment: failedCheckout, laterTerm: { id: 'manual-sub' } });
  const state = await paymentFailedState('u1', null, db);
  expect(state.failed).toBe(false);
  const laterQuery = db.userSubscription.findFirst.mock.calls.map((c) => c[0]).find((q) => q.where.startDate);
  expect(laterQuery.where.startDate).toEqual({ gt: JAN });
  expect(laterQuery.where.status).toBe('ACTIVE');
});

test('renewal failure during current paid term stays flagged', async () => {
  const current = { id: 'sub1', status: 'ACTIVE', billingModel: 'PREPAID', startDate: JAN, endDate: MAR };
  const renewalFailure = { ...failedCheckout, updatedAt: FEB };
  const state = await paymentFailedState('u1', current, fakeDb({ failedPayment: renewalFailure }));
  expect(state.failed).toBe(true);
  expect(state.keepsAccessUntil).toEqual(MAR);
  expect(state.message).toMatch(/stays active until its paid end date/);
});

test('later successful payment clears the flag', async () => {
  const state = await paymentFailedState('u1', null, fakeDb({ failedPayment: failedCheckout, paid: { id: 'p2' } }));
  expect(state.failed).toBe(false);
});

test('later completed recurring sale clears the flag', async () => {
  const failedSale = { id: 's1', amountMinor: 39900, paidAt: JAN, status: 'FAILED' };
  const state = await paymentFailedState('u1', null, fakeDb({ failedSale, sale: { id: 's2' } }));
  expect(state.failed).toBe(false);
});

test('failure with no plan and nothing later stays flagged', async () => {
  const state = await paymentFailedState('u1', null, fakeDb({ failedPayment: failedCheckout }));
  expect(state.failed).toBe(true);
  expect(state.message).toMatch(/no plan was activated/);
});

test('no failures at all: not flagged', async () => {
  const state = await paymentFailedState('u1', null, fakeDb());
  expect(state.failed).toBe(false);
});
