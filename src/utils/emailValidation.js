/**
 * Server-side email format validation for guest-facing forms.
 * Format only — this does not verify the mailbox exists or belongs
 * to the sender (no verification code by design).
 */
const EMAIL_REGEX = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

function normalizeEmail(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isValidEmail(value) {
    const email = normalizeEmail(value);
    if (!email || email.length > 254) return false;
    const at = email.lastIndexOf('@');
    if (at < 1 || at > 64) return false;
    const local = email.slice(0, at);
    if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
    const domain = email.slice(at + 1);
    if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.')) return false;
    const tld = domain.slice(domain.lastIndexOf('.') + 1);
    if (!/^[A-Za-z]{2,}$/.test(tld)) return false;
    return EMAIL_REGEX.test(email);
}

module.exports = { isValidEmail, normalizeEmail };
