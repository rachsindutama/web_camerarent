import { Timestamp } from 'firebase/firestore';
import { describe, expect, it } from 'vitest';
import { calculateOverdueFine } from '@/hooks/useOverdueCalc';
import { calculateTierPricing } from '@/lib/membership';
import type { Booking } from '@/types/schema';

describe('tier pricing and overdue fine calculations', () => {
  it('computes Basic tier pricing with 0% discount, full deposit, and full delivery fee', () => {
    const res = calculateTierPricing({
      tier: 'basic',
      grossSubtotal: 1_000_000,
      baseDeposit: 500_000,
      isDelivery: true,
      distanceKm: 10,
      deliveryRatePerKm: 12_000,
    });
    expect(res.discountAmount).toBe(0);
    expect(res.netSubtotal).toBe(1_000_000);
    expect(res.finalDeposit).toBe(500_000);
    expect(res.billableDeliveryKm).toBe(10);
    expect(res.deliveryFee).toBe(120_000);
    expect(res.totalAmount).toBe(1_620_000);
  });

  it('computes Premium tier pricing with -10% rental, -50% deposit, and 5km free delivery', () => {
    const res = calculateTierPricing({
      tier: 'premium',
      grossSubtotal: 1_000_000,
      baseDeposit: 500_000,
      isDelivery: true,
      distanceKm: 10,
      deliveryRatePerKm: 12_000,
    });
    expect(res.discountAmount).toBe(100_000);
    expect(res.netSubtotal).toBe(900_000);
    expect(res.finalDeposit).toBe(250_000);
    expect(res.billableDeliveryKm).toBe(5);
    expect(res.deliveryFee).toBe(60_000);
    expect(res.totalAmount).toBe(1_210_000);
  });

  it('computes overdue fines respecting Basic vs Premium extra grace period', () => {
    const endDate = new Date('2026-12-01T18:00:00Z');
    const tenant = { overdueGraceMinutes: 60, overdueHourlyRatePercent: 10 };
    const items: Booking['items'] = [
      {
        unitId: 'u1',
        equipmentId: 'e1',
        equipmentName: 'Sony FX3',
        serialNumber: 'SN-FX3-01',
        dailyRate: 1_000_000,
      },
    ];

    // Check at 19:30 (90m past 18:00):
    // Basic grace is 60m (19:00) -> 30m late -> 1 billable hour -> 10% of 1_000_000 = 100_000
    const basicRes = calculateOverdueFine(
      {
        endDate: Timestamp.fromDate(endDate),
        items,
        bookingStatus: 'active_rent',
        membershipTier: 'basic',
      },
      tenant,
      new Date('2026-12-01T19:30:00Z')
    );
    expect(basicRes.isOverdue).toBe(true);
    expect(basicRes.effectiveGraceMinutes).toBe(60);
    expect(basicRes.billableLateHours).toBe(1);
    expect(basicRes.estimatedFine).toBe(100_000);

    // Premium grace is 60m + 60m = 120m (20:00) -> NOT overdue at 19:30!
    const premiumGraceRes = calculateOverdueFine(
      {
        endDate: Timestamp.fromDate(endDate),
        items,
        bookingStatus: 'active_rent',
        membershipTier: 'premium',
      },
      tenant,
      new Date('2026-12-01T19:30:00Z')
    );
    expect(premiumGraceRes.isOverdue).toBe(false);
    expect(premiumGraceRes.effectiveGraceMinutes).toBe(120);
    expect(premiumGraceRes.estimatedFine).toBe(0);
  });

  it('accrues overdue fine only on active_rent and overdue statuses, not confirmed/pending/completed/cancelled', () => {
    const endDate = Timestamp.fromDate(new Date('2026-12-01T18:00:00Z'));
    const checkNow = new Date('2026-12-01T22:00:00Z'); // 3 hours past 60m grace
    const tenant = { overdueGraceMinutes: 60, overdueHourlyRatePercent: 10 };
    const items: Booking['items'] = [
      {
        unitId: 'u1',
        equipmentId: 'e1',
        equipmentName: 'Sony a7 IV',
        serialNumber: 'SN-A7IV-01',
        dailyRate: 450_000,
      },
    ];

    const nonActiveStatuses: Booking['bookingStatus'][] = [
      'pending_payment',
      'waiting_verification',
      'confirmed',
      'pending_settlement',
      'completed',
      'cancelled',
    ];
    for (const status of nonActiveStatuses) {
      const res = calculateOverdueFine(
        { endDate, items, bookingStatus: status, membershipTier: 'basic' },
        tenant,
        checkNow
      );
      expect(res.isOverdue).toBe(false);
      expect(res.estimatedFine).toBe(0);
    }

    for (const status of ['active_rent', 'overdue'] as const) {
      const res = calculateOverdueFine(
        { endDate, items, bookingStatus: status, membershipTier: 'basic' },
        tenant,
        checkNow
      );
      expect(res.isOverdue).toBe(true);
      expect(res.billableLateHours).toBe(3);
      expect(res.estimatedFine).toBe(135_000);
    }
  });
});

