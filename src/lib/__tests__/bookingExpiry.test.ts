import { Timestamp } from 'firebase/firestore';
import { describe, expect, it } from 'vitest';
import { getPaymentExpiryInfo } from '@/lib/bookingExpiry';
import type { Booking, BookingPayment } from '@/types/schema';

function makeBooking(createdAtDate: Date, overrides: Partial<Booking> = {}): Booking {
  const ts = Timestamp.fromDate(createdAtDate);
  return {
    id: 'bk-exp',
    invoiceNumber: 'INV/202612/2002',
    tenantId: 'branch-1',
    userId: 'user-1',
    items: [],
    startDate: ts,
    endDate: ts,
    bufferEndDate: ts,
    logisticsType: 'self_pickup',
    deliveryFee: 0,
    subtotal: 500_000,
    deposit: 200_000,
    overdueFine: 0,
    damageFine: 0,
    totalAmount: 700_000,
    paymentStatus: 'unpaid',
    bookingStatus: 'pending_payment',
    createdAt: ts,
    ...overrides,
  };
}

describe('getPaymentExpiryInfo', () => {
  const created = new Date('2026-12-01T10:00:00Z');

  it('tracks remaining time and urgency before deadline', () => {
    // 1h 45m elapsed out of 2h -> 15m left (urgent <= 30m)
    const nowMs = new Date('2026-12-01T11:45:00Z').getTime();
    const info = getPaymentExpiryInfo(makeBooking(created), 2, nowMs);
    expect(info.applies).toBe(true);
    expect(info.isExpired).toBe(false);
    expect(info.isUrgent).toBe(true);
    expect(info.labelEn).toBe('Pay within 15m');
  });

  it('marks booking as expired once deadline has passed', () => {
    const nowMs = new Date('2026-12-01T12:01:00Z').getTime();
    const info = getPaymentExpiryInfo(makeBooking(created), 2, nowMs);
    expect(info.applies).toBe(true);
    expect(info.isExpired).toBe(true);
  });

  it('disables auto-expiry when booking already has a valid installment submitted', () => {
    const payment: BookingPayment = {
      id: 'p1',
      stageName: 'DP',
      amount: 200_000,
      proofUrl: 'https://example.com/dp.png',
      status: 'waiting_verification',
      uploadedAt: Timestamp.fromDate(created),
    };
    const nowMs = new Date('2026-12-01T15:00:00Z').getTime();
    const info = getPaymentExpiryInfo(makeBooking(created, { payments: [payment] }), 2, nowMs);
    expect(info.applies).toBe(false);
    expect(info.isExpired).toBe(false);
  });

  it('disables auto-expiry for confirmed or cancelled bookings', () => {
    const nowMs = new Date('2026-12-01T15:00:00Z').getTime();
    expect(
      getPaymentExpiryInfo(
        makeBooking(created, { bookingStatus: 'confirmed', paymentStatus: 'paid' }),
        2,
        nowMs
      ).applies
    ).toBe(false);
    expect(
      getPaymentExpiryInfo(makeBooking(created, { bookingStatus: 'cancelled' }), 2, nowMs).applies
    ).toBe(false);
  });
});

