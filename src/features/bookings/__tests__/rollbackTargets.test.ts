import { Timestamp } from 'firebase/firestore';
import { describe, expect, it } from 'vitest';
import { getAllowedRollbackTargets } from '@/features/bookings/bookingInspectionOps';
import type { Booking } from '@/types/schema';

const ts = Timestamp.fromDate(new Date('2026-12-05T10:00:00Z'));

function makeBooking(overrides: Partial<Booking> = {}): Booking {
  return {
    id: 'bk-rb-1',
    invoiceNumber: 'INV/202612/7911',
    tenantId: 'branch-1',
    userId: 'user-1',
    items: [],
    startDate: ts,
    endDate: ts,
    bufferEndDate: ts,
    logisticsType: 'delivery',
    deliveryFee: 111_000,
    subtotal: 2_362_500,
    deposit: 0,
    overdueFine: 0,
    damageFine: 0,
    totalAmount: 2_473_500,
    paymentStatus: 'paid',
    bookingStatus: 'completed',
    createdAt: ts,
    ...overrides,
  };
}

describe('getAllowedRollbackTargets', () => {
  it('allows rolling back completed and pending_settlement bookings to active_rent or confirmed', () => {
    expect(getAllowedRollbackTargets(makeBooking({ bookingStatus: 'completed' }))).toEqual([
      'active_rent',
      'confirmed',
    ]);
    expect(getAllowedRollbackTargets(makeBooking({ bookingStatus: 'pending_settlement' }))).toEqual([
      'active_rent',
      'confirmed',
    ]);
  });

  it('allows rolling back cancelled bookings to confirmed or pending_payment based on verified payments', () => {
    expect(
      getAllowedRollbackTargets(
        makeBooking({ bookingStatus: 'cancelled', paymentStatus: 'unpaid', amountPaid: 0 })
      )
    ).toEqual(['pending_payment']);

    expect(
      getAllowedRollbackTargets(
        makeBooking({ bookingStatus: 'cancelled', paymentStatus: 'refunded', amountPaid: 2_473_500 })
      )
    ).toEqual(['confirmed', 'pending_payment']);
  });

  it('allows stepping back from overdue, active_rent, and confirmed cleanly', () => {
    expect(getAllowedRollbackTargets(makeBooking({ bookingStatus: 'overdue' }))).toEqual([
      'active_rent',
      'confirmed',
    ]);
    expect(getAllowedRollbackTargets(makeBooking({ bookingStatus: 'active_rent' }))).toEqual([
      'confirmed',
    ]);
    expect(getAllowedRollbackTargets(makeBooking({ bookingStatus: 'confirmed' }))).toEqual([
      'pending_payment',
    ]);
    expect(getAllowedRollbackTargets(makeBooking({ bookingStatus: 'pending_payment' }))).toEqual(
      []
    );
  });
});

