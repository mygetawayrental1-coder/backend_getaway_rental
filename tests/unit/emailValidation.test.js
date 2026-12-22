const { isValidEmail, normalizeEmail } = require('../../src/utils/emailValidation');

describe('guest email format validation', () => {
    test.each([
        'guest@example.com',
        'first.last+tag@sub.domain.co',
        '  Guest@Example.COM  ',
        'a@b.io',
    ])('accepts %s', (email) => expect(isValidEmail(email)).toBe(true));

    test.each([
        '',
        null,
        undefined,
        42,
        'not-an-email',
        'guest@',
        '@example.com',
        'guest@example',
        'guest@example.c',
        'guest @example.com',
        'guest@example .com',
        'guest@@example.com',
        'guest@example..com',
        '.guest@example.com',
        'guest@.example.com',
    ])('rejects %p', (email) => expect(isValidEmail(email)).toBe(false));

    test('normalizeEmail trims and lowercases', () => {
        expect(normalizeEmail('  Guest@Example.COM ')).toBe('guest@example.com');
        expect(normalizeEmail(null)).toBe('');
    });
});
