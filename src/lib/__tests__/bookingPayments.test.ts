import { Timestamp } from 'firebase/firestore';
import { describe, expect, it } from 'vitest';
import {
  computeNextPaymentStatus,
  getBookingPaymentSummary,
  suggestPaymentStageName,
} from '@/lib/bookingPayments';
import type { Booking, BookingPayment } from '@/types/schema';

const ts = Timestamp.fromDate(new Date('2026-12-01T09:00:00Z'));

function makeBooking(overrides: Partial<Booking> = {}): Booking {
  return {
    id: 'bk-1',
    invoiceNumber: 'INV/202612/1001',
    tenantId: 'branch-1',
    userId: 'user-1',
    items: [],
    startDate: ts,
    endDate: ts,
    bufferEndDate: ts,
    logisticsType: 'self_pickup',
    deliveryFee: 0,
    subtotal: 1_000_000,
    deposit: 500_000,
    overdueFine: 0,
    damageFine: 0,
    totalAmount: 1_500_000,
    paymentStatus: 'unpaid',
    bookingStatus: 'pending_payment',
    createdAt: ts,
    ...overrides,
  };
}

function makePayment(overrides: Partial<BookingPayment> = {}): BookingPayment {
  return {
    id: 'pay-1',
    stageName: 'Pembayaran 1 (DP)',
    amount: 500_000,
    proofUrl: 'https://example.com/proof.png',
    status: 'waiting_verification',
    uploadedAt: ts,
    ...overrides,
  };
}

const tx = (en: string, id: string) => `${en}|${id}`;

describe('bookingPayments split installment helpers', () => {
  it('handles unpaid booking without tranches', () => {
    const summary = getBookingPaymentSummary(makeBooking());
    expect(summary.verifiedAmount).toBe(0);
    expect(summary.pendingAmount).toBe(0);
    expect(summary.remainingAmount).toBe(1_500_000);
    expect(summary.remainingUncommitted).toBe(1_500_000);
    expect(summary.canUploadMore).toBe(true);
    expect(summary.isFullyPaid).toBe(false);
  });

  it('tracks partial DP verified, pending tranche, and rejected tranche correctly', () => {
    const payments: BookingPayment[] = [
      makePayment({ id: 'p1', amount: 500_000, status: 'verified' }),
      makePayment({ id: 'p2', stageName: 'Pembayaran 2', amount: 400_000, status: 'waiting_verification' }),
      makePayment({ id: 'p3', stageName: 'Invalid', amount: 999_999, status: 'rejected' }),
    ];

    const booking = makeBooking({
      payments,
      paymentStatus: computeNextPaymentStatus(1_500_000, payments),
    });

    const summary = getBookingPaymentSummary(booking);
    expect(booking.paymentStatus).toBe('waiting_verification');
    expect(summary.verifiedAmount).toBe(500_000);
    expect(summary.pendingAmount).toBe(400_000);
    expect(summary.rejectedCount).toBe(1);
    expect(summary.remainingAmount).toBe(1_000_000);
    expect(summary.remainingUncommitted).toBe(600_000);
    expect(summary.canUploadMore).toBe(true);
    expect(summary.isFullyPaid).toBe(false);
  });

  it('returns partial_paid when DP verified and nothing waiting', () => {
    const payments = [makePayment({ amount: 500_000, status: 'verified' })];
    expect(computeNextPaymentStatus(1_500_000, payments)).toBe('partial_paid');
  });

  it('marks paid once verified tranches reach totalAmount', () => {
    const payments = [
      makePayment({ id: 'p1', amount: 500_000, status: 'verified' }),
      makePayment({ id: 'p2', stageName: 'Pelunasan', amount: 1_000_000, status: 'verified' }),
    ];
    expect(computeNextPaymentStatus(1_500_000, payments)).toBe('paid');

    const summary = getBookingPaymentSummary(
      makeBooking({ payments, paymentStatus: 'paid', bookingStatus: 'confirmed' })
    );
    expect(summary.isFullyPaid).toBe(true);
    expect(summary.remainingAmount).toBe(0);
    expect(summary.canUploadMore).toBe(false);
  });

  it('supports legacy paid booking with empty payments array', () => {
    const summary = getBookingPaymentSummary(
      makeBooking({ paymentStatus: 'paid', bookingStatus: 'confirmed' })
    );
    expect(summary.verifiedAmount).toBe(1_500_000);
    expect(summary.isFullyPaid).toBe(true);
    expect(summary.canUploadMore).toBe(false);
  });

  it('suggests clear installment stage names', () => {
    expect(suggestPaymentStageName(makeBooking(), 500_000, 1_500_000, tx)).toBe(
      'Payment 1 (DP)|Pembayaran 1 (DP)'
    );
    expect(suggestPaymentStageName(makeBooking(), 1_500_000, 1_500_000, tx)).toBe(
      'Full Payment|Pelunasan'
    );
    const withDp = makeBooking({ payments: [makePayment({ status: 'verified' })] });
    expect(suggestPaymentStageName(withDp, 400_000, 1_000_000, tx)).toBe(
      'Payment 2|Pembayaran 2'
    );
    expect(suggestPaymentStageName(withDp, 1_000_000, 1_000_000, tx)).toBe(
      'Final Settlement|Pelunasan'
    );
  });
});

