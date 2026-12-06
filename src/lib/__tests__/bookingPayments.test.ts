import { Timestamp } from 'firebase/firestore';
import { describe, expect, it } from 'vitest';
import {
  computeNextPaymentStatus,
  getBookingPaymentSummary,
  getEffectiveBookingStatus,
  getEffectivePaymentStatus,
  reconcilePaymentsForRollback,
  resolveBookingPaymentMethod,
  suggestPaymentStageName,
} from '@/lib/bookingPayments';
import type { Booking, BookingPayment, PaymentStatus } from '@/types/schema';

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
    expect(summary.latestRejectedPayment?.id).toBe('p3');
    expect(summary.hasUnresolvedRejection).toBe(false);
    expect(summary.remainingAmount).toBe(1_000_000);
    expect(summary.remainingUncommitted).toBe(600_000);
    expect(summary.canUploadMore).toBe(true);
    expect(summary.isFullyPaid).toBe(false);
  });

  it('flags hasUnresolvedRejection when only rejected tranches remain', () => {
    const payments: BookingPayment[] = [
      makePayment({
        id: 'p-rej',
        stageName: 'Pembayaran 1 (DP)',
        amount: 500_000,
        status: 'rejected',
        notes: 'Bukti transfer buram',
      }),
    ];
    const booking = makeBooking({
      payments,
      paymentStatus: computeNextPaymentStatus(1_500_000, payments),
    });
    const summary = getBookingPaymentSummary(booking);
    expect(booking.paymentStatus).toBe('unpaid');
    expect(summary.hasUnresolvedRejection).toBe(true);
    expect(summary.latestRejectedPayment?.notes).toBe('Bukti transfer buram');
    expect(summary.canUploadMore).toBe(true);
  });

  it('clears hasUnresolvedRejection when a newer partial DP payment is verified after an earlier rejection', () => {
    const t2021 = Timestamp.fromDate(new Date('2026-12-05T13:21:00Z'));
    const t2022 = Timestamp.fromDate(new Date('2026-12-05T13:22:00Z'));
    const payments: BookingPayment[] = [
      makePayment({
        id: 'p-old-rej',
        stageName: 'Payment 1 (DP)',
        amount: 2_000_000,
        status: 'rejected',
        uploadedAt: t2021,
        verifiedAt: t2021,
      }),
      makePayment({
        id: 'p-new-ok',
        stageName: 'Pembayaran 1 (DP)',
        amount: 2_117_250,
        status: 'verified',
        uploadedAt: t2022,
        verifiedAt: t2022,
      }),
    ];
    const booking = makeBooking({
      totalAmount: 4_234_500,
      payments,
      paymentStatus: computeNextPaymentStatus(4_234_500, payments),
    });
    const summary = getBookingPaymentSummary(booking);
    expect(booking.paymentStatus).toBe('partial_paid');
    expect(summary.latestPayment?.id).toBe('p-new-ok');
    expect(summary.hasUnresolvedRejection).toBe(false);
  });

  it('flags hasUnresolvedRejection when an earlier DP is verified but the latest follow-up payment is rejected', () => {
    const t2020 = Timestamp.fromDate(new Date('2026-12-05T13:20:00Z'));
    const t2025 = Timestamp.fromDate(new Date('2026-12-05T13:25:00Z'));
    const payments: BookingPayment[] = [
      makePayment({
        id: 'p-dp-ok',
        stageName: 'Pembayaran 1 (DP)',
        amount: 500_000,
        status: 'verified',
        uploadedAt: t2020,
        verifiedAt: t2020,
      }),
      makePayment({
        id: 'p-pelunasan-rej',
        stageName: 'Pelunasan',
        amount: 1_000_000,
        status: 'rejected',
        uploadedAt: t2025,
        verifiedAt: t2025,
      }),
    ];
    const booking = makeBooking({
      payments,
      paymentStatus: computeNextPaymentStatus(1_500_000, payments),
    });
    const summary = getBookingPaymentSummary(booking);
    expect(booking.paymentStatus).toBe('partial_paid');
    expect(summary.latestPayment?.id).toBe('p-pelunasan-rej');
    expect(summary.hasUnresolvedRejection).toBe(true);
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

  it('never marks booking fully paid when installments only cover DP even if paymentStatus was set to paid/refunded', () => {
    const payments: BookingPayment[] = [
      makePayment({
        id: 'p-dp',
        stageName: 'Pembayaran 1 (DP)',
        amount: 2_117_250,
        status: 'verified',
      }),
    ];
    const booking = makeBooking({
      subtotal: 1_200_000,
      deliveryFee: 34_500,
      deposit: 3_000_000,
      totalAmount: 4_234_500,
      payments,
      paymentStatus: 'refunded',
      bookingStatus: 'completed',
    });
    const summary = getBookingPaymentSummary(booking);
    expect(summary.isFullyPaid).toBe(false);
    expect(summary.isBaseFullyPaid).toBe(false);
    expect(summary.remainingAmount).toBe(2_117_250);
    expect(summary.baseRemainingAmount).toBe(2_117_250);
  });

  it('keeps isBaseFullyPaid true when base bill is fully paid even after overdueFine increases totalAmount', () => {
    const payments: BookingPayment[] = [
      makePayment({
        id: 'p-full',
        stageName: 'Pelunasan',
        amount: 1_500_000,
        status: 'verified',
      }),
    ];
    const booking = makeBooking({
      subtotal: 1_000_000,
      deliveryFee: 0,
      deposit: 500_000,
      overdueFine: 200_000,
      totalAmount: 1_700_000,
      payments,
      paymentStatus: 'paid',
      bookingStatus: 'active_rent',
    });
    const summary = getBookingPaymentSummary(booking);
    expect(summary.baseTotal).toBe(1_500_000);
    expect(summary.baseRemainingAmount).toBe(0);
    expect(summary.isBaseFullyPaid).toBe(true);
    expect(summary.isFullyPaid).toBe(false);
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

  it('resolves booking paymentMethod from latest verified installment and defaults to bank_transfer', () => {
    expect(resolveBookingPaymentMethod(makeBooking())).toBe('bank_transfer');

    const withCashAndRejectedQris = makeBooking({
      payments: [
        makePayment({ id: 'p1', status: 'verified', paymentMethod: 'cash' }),
        makePayment({ id: 'p2', status: 'rejected', paymentMethod: 'qris' }),
      ],
    });
    expect(resolveBookingPaymentMethod(withCashAndRejectedQris)).toBe('cash');

    const withUpgradedMethod = makeBooking({
      payments: [
        makePayment({ id: 'p1', status: 'verified', paymentMethod: 'bank_transfer' }),
        makePayment({ id: 'p2', status: 'verified', paymentMethod: 'qris' }),
      ],
    });
    expect(resolveBookingPaymentMethod(withUpgradedMethod)).toBe('qris');
  });

  it('keeps payment access open on completed bookings with unpaid extra fines (INV/202612/3827)', () => {
    const payments: BookingPayment[] = [
      makePayment({
        id: 'p1',
        stageName: 'Pembayaran 1 (DP)',
        amount: 405_000,
        status: 'verified',
      }),
      makePayment({
        id: 'p2',
        stageName: 'Pelunasan',
        amount: 450_000,
        status: 'verified',
      }),
    ];
    const completedWithUnpaidFine = makeBooking({
      subtotal: 810_000,
      deliveryFee: 0,
      deposit: 0,
      overdueFine: 45_000,
      damageFine: 50_000,
      totalAmount: 905_000,
      payments,
      paymentStatus: 'paid',
      bookingStatus: 'completed',
    });

    const summary = getBookingPaymentSummary(completedWithUnpaidFine);
    expect(summary.remainingAmount).toBe(50_000);
    expect(summary.isFullyPaid).toBe(false);
    expect(summary.canUploadMore).toBe(true);
    expect(getEffectivePaymentStatus(completedWithUnpaidFine, summary)).toBe('partial_paid');
    expect(getEffectiveBookingStatus(completedWithUnpaidFine, summary)).toBe('pending_settlement');
  });

  it('closes upload access when a completed booking has zero remaining balance', () => {
    const payments: BookingPayment[] = [
      makePayment({ id: 'p1', amount: 1_500_000, status: 'verified' }),
    ];
    const settledCompleted = makeBooking({
      payments,
      paymentStatus: 'paid',
      bookingStatus: 'completed',
    });

    const summary = getBookingPaymentSummary(settledCompleted);
    expect(summary.remainingAmount).toBe(0);
    expect(summary.isFullyPaid).toBe(true);
    expect(summary.canUploadMore).toBe(false);
    expect(getEffectivePaymentStatus(settledCompleted, summary)).toBe('paid');
    expect(getEffectiveBookingStatus(settledCompleted, summary)).toBe('completed');
  });

  it('flags rejected fine receipts on completed bookings while keeping upload access open', () => {
    const t1 = Timestamp.fromDate(new Date('2026-12-05T13:00:00Z'));
    const t2 = Timestamp.fromDate(new Date('2026-12-06T10:00:00Z'));
    const payments: BookingPayment[] = [
      makePayment({ id: 'p-base', amount: 1_500_000, status: 'verified', uploadedAt: t1, verifiedAt: t1 }),
      makePayment({
        id: 'p-fine-rej',
        stageName: 'Pelunasan Denda Kerusakan',
        amount: 50_000,
        status: 'rejected',
        uploadedAt: t2,
      }),
    ];
    const booking = makeBooking({
      damageFine: 50_000,
      totalAmount: 1_550_000,
      payments,
      paymentStatus: computeNextPaymentStatus(1_550_000, payments),
      bookingStatus: 'completed',
    });

    const summary = getBookingPaymentSummary(booking);
    expect(summary.hasUnresolvedRejection).toBe(true);
    expect(summary.canUploadMore).toBe(true);
    expect(getEffectivePaymentStatus(booking, summary)).toBe('partial_paid');
  });

  it('suggests fine settlement labels when base bill is paid and fines remain', () => {
    const basePaid = [makePayment({ id: 'p-base', amount: 1_500_000, status: 'verified' })];

    expect(
      suggestPaymentStageName(
        makeBooking({ damageFine: 50_000, totalAmount: 1_550_000, payments: basePaid }),
        50_000,
        50_000,
        tx
      )
    ).toBe('Damage Fine Settlement|Pelunasan Denda Kerusakan');

    expect(
      suggestPaymentStageName(
        makeBooking({ overdueFine: 45_000, totalAmount: 1_545_000, payments: basePaid }),
        45_000,
        45_000,
        tx
      )
    ).toBe('Overdue Fine Settlement|Pelunasan Denda Overdue');

    expect(
      suggestPaymentStageName(
        makeBooking({
          overdueFine: 45_000,
          damageFine: 50_000,
          totalAmount: 1_595_000,
          payments: basePaid,
        }),
        95_000,
        95_000,
        tx
      )
    ).toBe('Overdue & Damage Fine Settlement|Pelunasan Denda Overdue & Kerusakan');
  });

  it('treats blank or missing paymentStatus with empty payments as unpaid even if stale amountPaid exists', () => {
    const staleBooking = makeBooking({
      subtotal: 810_000,
      deposit: 0,
      totalAmount: 810_000,
      amountPaid: 1_400_000,
      payments: [],
      paymentStatus: '' as PaymentStatus,
      bookingStatus: 'confirmed',
    });

    const summary = getBookingPaymentSummary(staleBooking);
    expect(summary.verifiedAmount).toBe(0);
    expect(summary.remainingAmount).toBe(810_000);
    expect(summary.isFullyPaid).toBe(false);
    expect(getEffectivePaymentStatus(staleBooking, summary)).toBe('unpaid');
  });

  it('caps legacy partial_paid amountPaid at totalAmount when payments array is empty', () => {
    const partialLegacy = makeBooking({
      subtotal: 810_000,
      deposit: 0,
      totalAmount: 810_000,
      amountPaid: 1_400_000,
      payments: [],
      paymentStatus: 'partial_paid',
      bookingStatus: 'active_rent',
    });

    const summary = getBookingPaymentSummary(partialLegacy);
    expect(summary.verifiedAmount).toBe(810_000);
    expect(summary.remainingAmount).toBe(0);
    expect(summary.isFullyPaid).toBe(true);
    expect(getEffectivePaymentStatus(partialLegacy, summary)).toBe('paid');
  });

  it('keeps unpaid legacy booking at zero verifiedAmount even if amountPaid holds stale data', () => {
    const unpaidWithStaleAmount = makeBooking({
      subtotal: 810_000,
      deposit: 0,
      totalAmount: 810_000,
      amountPaid: 1_400_000,
      payments: [],
      paymentStatus: 'unpaid',
      bookingStatus: 'active_rent',
    });

    const summary = getBookingPaymentSummary(unpaidWithStaleAmount);
    expect(summary.verifiedAmount).toBe(0);
    expect(summary.remainingAmount).toBe(810_000);
    expect(summary.isFullyPaid).toBe(false);
    expect(getEffectivePaymentStatus(unpaidWithStaleAmount, summary)).toBe('unpaid');
  });

  it('trims mixed Pelunasan tranche down to baseTotal during rollback cleanup', () => {
    const payments: BookingPayment[] = [
      makePayment({
        id: 'pay_dp_3827',
        stageName: 'Pembayaran 1 (DP)',
        amount: 405_000,
        status: 'verified',
      }),
      makePayment({
        id: '74904303-5e47-400e-91ca-b7e5a37d5106',
        stageName: 'Pelunasan',
        amount: 905_000,
        status: 'verified',
      }),
    ];

    const reconciled = reconcilePaymentsForRollback(payments, 810_000);
    expect(reconciled).toHaveLength(2);
    expect(reconciled[0].amount).toBe(405_000);
    expect(reconciled[1].amount).toBe(405_000);
    expect(reconciled.reduce((s, p) => s + p.amount, 0)).toBe(810_000);
  });

  it('drops explicit fine tranches and pure excess verified tranches beyond baseTotal', () => {
    const payments: BookingPayment[] = [
      makePayment({
        id: 'p-base',
        stageName: 'Pelunasan',
        amount: 810_000,
        status: 'verified',
      }),
      makePayment({
        id: 'ovd_123',
        stageName: 'Overdue settlement',
        amount: 135_000,
        status: 'verified',
      }),
      makePayment({
        id: 'dmg_456',
        stageName: 'Custom extra',
        amount: 200_000,
        status: 'verified',
      }),
      makePayment({
        id: 'p-fine-name',
        stageName: 'Denda Kerusakan',
        amount: 500_000,
        status: 'verified',
      }),
      makePayment({
        id: 'p-excess',
        stageName: 'Pelunasan Tambahan',
        amount: 500_000,
        status: 'verified',
      }),
    ];

    const reconciled = reconcilePaymentsForRollback(payments, 810_000);
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0].id).toBe('p-base');
    expect(reconciled[0].amount).toBe(810_000);
  });

  it('drops pending fine tranches when baseTotal is covered and trims partial pending tranche to remaining budget', () => {
    const fullyCoveredBase: BookingPayment[] = [
      makePayment({ id: 'p-1', stageName: 'Pelunasan', amount: 810_000, status: 'verified' }),
      makePayment({ id: 'p-2', stageName: 'Pelunasan', amount: 500_000, status: 'waiting_verification' }),
    ];
    const resCovered = reconcilePaymentsForRollback(fullyCoveredBase, 810_000);
    expect(resCovered.map((p) => p.id)).toEqual(['p-1']);

    const partialBase: BookingPayment[] = [
      makePayment({ id: 'p-dp', stageName: 'Pembayaran 1 (DP)', amount: 405_000, status: 'verified' }),
      makePayment({ id: 'p-pend', stageName: 'Pelunasan', amount: 905_000, status: 'waiting_verification' }),
    ];
    const resPartial = reconcilePaymentsForRollback(partialBase, 810_000);
    expect(resPartial).toHaveLength(2);
    expect(resPartial[1].status).toBe('waiting_verification');
    expect(resPartial[1].amount).toBe(405_000);
  });
});

