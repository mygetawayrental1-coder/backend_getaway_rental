jest.mock('../../src/config/database', () => ({}));
const { backoffMs, MAX_ATTEMPTS } = require('../../src/services/emailOutbox.service');

test('email retry backoff doubles from 1 minute and caps at 1 hour', () => {
  expect(backoffMs(1)).toBe(60000);
  expect(backoffMs(2)).toBe(120000);
  expect(backoffMs(3)).toBe(240000);
  expect(backoffMs(6)).toBe(1920000);
  expect(backoffMs(7)).toBe(3600000);
  expect(backoffMs(20)).toBe(3600000);
});

test('email outbox gives up after a bounded number of attempts', () => {
  expect(MAX_ATTEMPTS).toBeGreaterThan(1);
  expect(MAX_ATTEMPTS).toBeLessThanOrEqual(20);
});
