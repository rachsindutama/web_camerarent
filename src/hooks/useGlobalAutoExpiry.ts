import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { toast } from 'sonner';
import { db } from '@/lib/firebase';
import { expireStalePendingBookings, getPaymentExpiryInfo } from '@/lib/bookingExpiry';
import { useAuth } from '@/hooks/useAuth';
import { useI18n } from '@/hooks/useI18n';
import { usePlatformSettings } from '@/hooks/usePlatformSettings';
import { useTenant } from '@/hooks/useTenant';
import type { Booking } from '@/types/schema';

export function useGlobalAutoExpiry(): void {
  const queryClient = useQueryClient();
  const { userProfile } = useAuth();
  const { activeTenantId, isAllTenants } = useTenant();
  const { settings } = usePlatformSettings();
  const { tx } = useI18n();
  const sweptIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!db || !userProfile) return;
    const firestore = db;
    const role = userProfile.role;
    const isOperator = role === 'superadmin' || role === 'admin' || role === 'staff';
    const allTenants = role === 'superadmin' && isAllTenants;

    if (isOperator && !allTenants && !activeTenantId) return;

    const runSweep = async () => {
      try {
        const q = !isOperator
          ? query(
              collection(firestore, 'bookings'),
              where('userId', '==', userProfile.uid),
              where('bookingStatus', '==', 'pending_payment')
            )
          : allTenants
            ? query(collection(firestore, 'bookings'), where('bookingStatus', '==', 'pending_payment'))
            : query(
                collection(firestore, 'bookings'),
                where('tenantId', '==', activeTenantId),
                where('bookingStatus', '==', 'pending_payment')
              );

        const snap = await getDocs(q);
        const nowMs = Date.now();
        const candidates = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }) as Booking)
          .filter(
            (b) =>
              !sweptIdsRef.current.has(b.id) &&
              getPaymentExpiryInfo(b, settings.paymentExpiryHours, nowMs).isExpired
          );

        if (candidates.length === 0) return;
        candidates.forEach((b) => sweptIdsRef.current.add(b.id));

        const expiredInvoices = await expireStalePendingBookings(
          candidates,
          settings.paymentExpiryHours,
          nowMs
        );
        if (expiredInvoices.length > 0) {
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: ['bookings'] }),
            queryClient.invalidateQueries({ queryKey: ['availability'] }),
            queryClient.invalidateQueries({ queryKey: ['sidebar-badges'] }),
          ]);
          toast.info(
            tx(
              `${expiredInvoices.length} unpaid booking(s) expired & released (${expiredInvoices.join(', ')}).`,
              `${expiredInvoices.length} booking belum dibayar kedaluwarsa & unit dilepas (${expiredInvoices.join(', ')}).`
            )
          );
        }
      } catch {
        // Silent background sweep fallback
      }
    };

    void runSweep();
    const interval = window.setInterval(() => {
      void runSweep();
    }, 60_000);

    return () => window.clearInterval(interval);
  }, [activeTenantId, isAllTenants, queryClient, settings.paymentExpiryHours, tx, userProfile]);
}

