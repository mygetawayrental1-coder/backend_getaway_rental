const prisma = require('../config/database');

const MAX_ATTEMPTS = Number(process.env.EMAIL_OUTBOX_MAX_ATTEMPTS) || 8;
const BATCH_SIZE = 25;
const STALE_SENDING_MS = 10 * 60 * 1000;
let running = false;

function backoffMs(attempts) {
  // 1m, 2m, 4m, ... capped at 1h.
  return Math.min(3600000, 60000 * 2 ** Math.min(Math.max(attempts - 1, 0), 6));
}

function providerMessageId(result) {
  if (!result || typeof result !== 'object') return null;
  const id = result.messageId || (Array.isArray(result.messageIds) ? result.messageIds[0] : null);
  return id ? String(id) : null;
}

/**
 * Persist an email, then try to send it immediately.
 * The row is the source of truth: a failed send stays PENDING with a
 * nextAttemptAt and is retried by the worker; it is never silently lost.
 * dedupeKey makes queueing idempotent — re-queueing the same key returns
 * the existing row and never sends twice after success.
 */
async function queueEmail({ dedupeKey, to, bcc, subject, html, text }) {
  if (!dedupeKey) throw new Error('queueEmail requires a dedupeKey.');
  const recipients = (Array.isArray(to) ? to : [to]).filter(Boolean).map((e) => String(e).trim());
  if (!recipients.length) throw new Error('Cannot queue email: missing recipient address.');

  const row = await prisma.emailOutbox.upsert({
    where: { dedupeKey },
    update: {},
    create: {
      dedupeKey,
      to: recipients.join(', '),
      bcc: bcc ? (Array.isArray(bcc) ? bcc : [bcc]).filter(Boolean).join(', ') || null : null,
      subject,
      html: html || null,
      text: text || null,
      status: 'PENDING',
      maxAttempts: MAX_ATTEMPTS,
      nextAttemptAt: new Date(),
    },
  });

  if (row.status === 'SENT') return { queued: true, deduped: true, id: row.id, status: row.status };
  const attempted = await attemptSend(row);
  return { queued: true, id: row.id, status: attempted.status };
}

async function attemptSend(row) {
  // Claim by compare-and-swap so two workers/instances cannot send twice.
  // A SENDING row older than STALE_SENDING_MS is reclaimable (process died mid-send).
  const staleBefore = new Date(Date.now() - STALE_SENDING_MS);
  const claim = await prisma.emailOutbox.updateMany({
    where: {
      id: row.id,
      OR: [
        { status: 'PENDING', nextAttemptAt: row.nextAttemptAt },
        { status: 'SENDING', updatedAt: { lt: staleBefore } },
      ],
    },
    data: { status: 'SENDING', attempts: { increment: 1 } },
  });
  if (!claim.count) {
    const current = await prisma.emailOutbox.findUnique({ where: { id: row.id } });
    return current || row;
  }

  const attempts = row.attempts + 1;
  try {
    const { sendEmailNow } = require('./email.service');
    const result = await sendEmailNow({
      to: row.to.split(',').map((e) => e.trim()).filter(Boolean),
      bcc: row.bcc ? row.bcc.split(',').map((e) => e.trim()).filter(Boolean) : undefined,
      subject: row.subject,
      html: row.html || undefined,
      text: row.text || undefined,
    });
    return prisma.emailOutbox.update({
      where: { id: row.id },
      data: {
        status: 'SENT',
        sentAt: new Date(),
        lastError: null,
        providerMessageId: providerMessageId(result),
      },
    });
  } catch (err) {
    const exhausted = attempts >= (row.maxAttempts || MAX_ATTEMPTS);
    const updated = await prisma.emailOutbox.update({
      where: { id: row.id },
      data: {
        status: exhausted ? 'FAILED' : 'PENDING',
        lastError: String(err.message || err).slice(0, 1000),
        nextAttemptAt: new Date(Date.now() + backoffMs(attempts)),
      },
    });
    if (exhausted) {
      console.error(
        `[email-outbox] FAILED permanently after ${attempts} attempts: ${row.dedupeKey} to ${row.to}: ${updated.lastError}`,
      );
    } else {
      console.warn(
        `[email-outbox] send failed (attempt ${attempts}/${row.maxAttempts || MAX_ATTEMPTS}), will retry: ${row.dedupeKey}: ${updated.lastError}`,
      );
    }
    return updated;
  }
}

async function processDueEmails() {
  if (running) return;
  running = true;
  try {
    const now = new Date();
    const staleBefore = new Date(Date.now() - STALE_SENDING_MS);
    const due = await prisma.emailOutbox.findMany({
      where: {
        OR: [
          { status: 'PENDING', nextAttemptAt: { lte: now } },
          { status: 'SENDING', updatedAt: { lt: staleBefore } },
        ],
      },
      orderBy: { nextAttemptAt: 'asc' },
      take: BATCH_SIZE,
    });
    for (const row of due) {
      await attemptSend(row).catch((err) =>
        console.error('[email-outbox] attempt crashed:', row.dedupeKey, err.message),
      );
    }
  } catch (err) {
    console.error('[email-outbox] batch failed:', err.message);
  } finally {
    running = false;
  }
}

function startEmailRetryWorker() {
  if (process.env.NODE_ENV === 'test') return;
  const timer = setInterval(() => void processDueEmails(), 60000);
  timer.unref();
  void processDueEmails();
}

module.exports = { queueEmail, processDueEmails, startEmailRetryWorker, backoffMs, MAX_ATTEMPTS };
