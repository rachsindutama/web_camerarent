import type {
  Booking,
  BookingPayment,
  BookingStatus,
  PaymentStatus,
  Transaction,
} from '@/types/schema';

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
  } else if (booking.paymentStatus === 'partial_paid') {
    const rawPaid = Math.max(0, Number(booking.amountPaid) || 0);
    verifiedAmount = booking.totalAmount > 0 ? Math.min(booking.totalAmount, rawPaid) : rawPaid;
  } else {
    verifiedAmount = 0;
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
    !isFullyPaid &&
    !hasPendingInstallments &&
    latestPayment?.status === 'rejected';

  const canUploadMore =
    booking.bookingStatus !== 'cancelled' &&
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

export function getEffectivePaymentStatus(
  booking: Booking,
  summary: BookingPaymentSummary = getBookingPaymentSummary(booking)
): PaymentStatus {
  if (summary.hasPendingInstallments) return 'waiting_verification';
  if (summary.isFullyPaid) {
    return booking.paymentStatus === 'refunded' ? 'refunded' : 'paid';
  }
  if (summary.verifiedAmount > 0 && booking.bookingStatus !== 'cancelled') {
    return 'partial_paid';
  }
  return booking.paymentStatus || 'unpaid';
}

export function getEffectiveBookingStatus(
  booking: Booking,
  summary: BookingPaymentSummary = getBookingPaymentSummary(booking)
): BookingStatus {
  if (
    booking.bookingStatus === 'completed' &&
    !summary.isFullyPaid &&
    summary.remainingAmount > 0
  ) {
    return 'pending_settlement';
  }
  return booking.bookingStatus;
}

export function suggestPaymentStageName(
  booking: Booking,
  amount: number,
  remainingUncommitted: number,
  tx: (en: string, id: string) => string
): string {
  const summary = getBookingPaymentSummary(booking);
  if (summary.isBaseFullyPaid && (booking.overdueFine > 0 || booking.damageFine > 0)) {
    if (booking.damageFine > 0 && booking.overdueFine > 0) {
      return tx('Overdue & Damage Fine Settlement', 'Pelunasan Denda Overdue & Kerusakan');
    }
    if (booking.damageFine > 0) {
      return tx('Damage Fine Settlement', 'Pelunasan Denda Kerusakan');
    }
    return tx('Overdue Fine Settlement', 'Pelunasan Denda Overdue');
  }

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

const FINE_TRANCHE_PATTERN = /denda|overdue|damage|kerusakan/i;

function clampTranchesByStatus(
  tranches: BookingPayment[],
  targetStatus: BookingPayment['status'],
  initialBudget: number
): { result: BookingPayment[]; remainingBudget: number } {
  let remainingBudget = Math.max(0, initialBudget);
  const result: BookingPayment[] = [];
  for (const tranche of tranches) {
    if (tranche.status !== targetStatus) {
      result.push(tranche);
      continue;
    }
    const amt = Math.max(0, Number(tranche.amount) || 0);
    if (remainingBudget <= 0 || amt <= 0) continue;
    if (amt > remainingBudget) {
      result.push({ ...tranche, amount: remainingBudget });
      remainingBudget = 0;
    } else {
      result.push(tranche);
      remainingBudget -= amt;
    }
  }
  return { result, remainingBudget };
}

/**
 * Removes explicit fine tranches and caps remaining verified/pending payment
 * amounts at the base rental total when cleaning up settlement fines during rollback.
 */
export function reconcilePaymentsForRollback(
  payments: BookingPayment[],
  baseTotal: number
): BookingPayment[] {
  const nonFineTranches = payments.filter(
    (p) =>
      !(
        p.id.startsWith('ovd_') ||
        p.id.startsWith('dmg_') ||
        FINE_TRANCHE_PATTERN.test(p.stageName)
      )
  );
  const verifiedBudget = Math.max(0, Math.round(Number(baseTotal) || 0));
  const pass1 = clampTranchesByStatus(nonFineTranches, 'verified', verifiedBudget);
  const pass2 = clampTranchesByStatus(
    pass1.result,
    'waiting_verification',
    pass1.remainingBudget
  );
  return pass2.result;
}
