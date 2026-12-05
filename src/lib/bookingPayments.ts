import type { Booking, BookingPayment, PaymentStatus, Transaction } from '@/types/schema';

export interface BookingPaymentSummary {
  payments: BookingPayment[];
  verifiedAmount: number;
  pendingAmount: number;
  rejectedCount: number;
  latestPayment: BookingPayment | null;
  latestRejectedPayment: BookingPayment | null;
  hasUnresolvedRejection: boolean;
  baseTotal: number;
  baseRemainingAmount: number;
  isBaseFullyPaid: boolean;
  remainingAmount: number;
  remainingUncommitted: number;
  hasPendingInstallments: boolean;
  isFullyPaid: boolean;
  canUploadMore: boolean;
}

export function getBookingPaymentSummary(booking: Booking): BookingPaymentSummary {
  const payments = booking.payments ?? [];

  let verifiedAmount = 0;
  let pendingAmount = 0;
  let rejectedCount = 0;
  let latestPayment: BookingPayment | null = null;
  let latestPaymentTs = -1;
  let latestRejectedPayment: BookingPayment | null = null;

  if (payments.length > 0) {
    for (const p of payments) {
      const pTs = p.verifiedAt?.toMillis?.() ?? p.uploadedAt?.toMillis?.() ?? 0;
      if (pTs >= latestPaymentTs) {
        latestPayment = p;
        latestPaymentTs = pTs;
      }

      if (p.status === 'verified') {
        verifiedAmount += Math.max(0, Number(p.amount) || 0);
      } else if (p.status === 'waiting_verification') {
        pendingAmount += Math.max(0, Number(p.amount) || 0);
      } else if (p.status === 'rejected') {
        rejectedCount += 1;
        latestRejectedPayment = p;
      }
    }
  } else if (booking.paymentStatus === 'paid' || booking.paymentStatus === 'refunded') {
    verifiedAmount = booking.totalAmount;
  } else {
    verifiedAmount = Math.max(0, Number(booking.amountPaid) || 0);
  }

  const baseTotal =
    Math.max(0, Number(booking.subtotal) || 0) +
    Math.max(0, Number(booking.deliveryFee) || 0) +
    Math.max(0, Number(booking.deposit) || 0);
  const remainingAmount = Math.max(0, booking.totalAmount - verifiedAmount);
  const baseRemainingAmount = Math.max(0, baseTotal - verifiedAmount);
  const remainingUncommitted = Math.max(0, booking.totalAmount - verifiedAmount - pendingAmount);
  const isFullyPaid =
    payments.length > 0
      ? booking.totalAmount > 0
        ? verifiedAmount >= booking.totalAmount
        : true
      : booking.paymentStatus === 'paid' ||
        booking.paymentStatus === 'refunded' ||
        (booking.totalAmount > 0 && verifiedAmount >= booking.totalAmount);
  const isBaseFullyPaid =
    payments.length > 0
      ? baseTotal > 0
        ? verifiedAmount >= baseTotal
        : isFullyPaid
      : isFullyPaid;

  const hasPendingInstallments =
    payments.some((p) => p.status === 'waiting_verification') ||
    (payments.length === 0 && booking.paymentStatus === 'waiting_verification');

  const hasUnresolvedRejection =
    booking.bookingStatus !== 'cancelled' &&
    booking.bookingStatus !== 'completed' &&
    !isFullyPaid &&
    !hasPendingInstallments &&
    latestPayment?.status === 'rejected';

  const canUploadMore =
    booking.bookingStatus !== 'cancelled' &&
    booking.bookingStatus !== 'completed' &&
    !isFullyPaid &&
    remainingUncommitted > 0;

  return {
    payments,
    verifiedAmount,
    pendingAmount,
    rejectedCount,
    latestPayment,
    latestRejectedPayment,
    hasUnresolvedRejection,
    baseTotal,
    baseRemainingAmount,
    isBaseFullyPaid,
    remainingAmount,
    remainingUncommitted,
    hasPendingInstallments,
    isFullyPaid,
    canUploadMore,
  };
}

export function resolveBookingPaymentMethod(
  booking: Booking
): Transaction['paymentMethod'] {
  const verified = (booking.payments ?? []).filter((p) => p.status === 'verified');
  for (let i = verified.length - 1; i >= 0; i -= 1) {
    if (verified[i]?.paymentMethod) {
      return verified[i].paymentMethod!;
    }
  }
  return 'bank_transfer';
}

export function computeNextPaymentStatus(
  totalAmount: number,
  payments: BookingPayment[]
): PaymentStatus {
  const verifiedSum = payments
    .filter((p) => p.status === 'verified')
    .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  const hasPending = payments.some((p) => p.status === 'waiting_verification');

  if (totalAmount > 0 && verifiedSum >= totalAmount) return 'paid';
  if (hasPending) return 'waiting_verification';
  if (verifiedSum > 0) return 'partial_paid';
  return 'unpaid';
}

export function suggestPaymentStageName(
  booking: Booking,
  amount: number,
  remainingUncommitted: number,
  tx: (en: string, id: string) => string
): string {
  const validCount = (booking.payments ?? []).filter((p) => p.status !== 'rejected').length;
  const coversAllRemaining = amount >= remainingUncommitted && remainingUncommitted > 0;

  if (coversAllRemaining) {
    return validCount === 0
      ? tx('Full Payment', 'Pelunasan')
      : tx('Final Settlement', 'Pelunasan');
  }
  if (validCount === 0) {
    return tx('Payment 1 (DP)', 'Pembayaran 1 (DP)');
  }
  return tx(`Payment ${validCount + 1}`, `Pembayaran ${validCount + 1}`);
}
