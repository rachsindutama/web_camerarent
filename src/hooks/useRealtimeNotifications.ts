import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { toast } from 'sonner';
import { db } from '@/lib/firebase';
import { useAuth } from '@/hooks/useAuth';
import { useI18n } from '@/hooks/useI18n';
import { useSidebarBadges } from '@/hooks/useSidebarBadges';
import { useTenant } from '@/hooks/useTenant';
import type { ChatThread } from '@/types/schema';

const BROWSER_NOTIF_KEY = 'camerarent-browser-notif-enabled';

export interface NotificationFeedItem {
  id: string;
  title: string;
  description: string;
  href: string;
  severity: 'normal' | 'warning' | 'urgent';
}

export function useRealtimeNotifications() {
  const queryClient = useQueryClient();
  const { userProfile } = useAuth();
  const { activeTenantId, isAllTenants } = useTenant();
  const { tx } = useI18n();
  const badges = useSidebarBadges();

  const [browserPushEnabled, setBrowserPushEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(BROWSER_NOTIF_KEY) === 'true';
    } catch {
      return false;
    }
  });

  const initializedRef = useRef(false);
  const lastSeenMapRef = useRef<Record<string, number>>({});

  // Subscribe to incoming chat updates to trigger real-time toast & browser notification
  useEffect(() => {
    if (!db || !userProfile) return;
    const role = userProfile.role;
    const isOperator = role === 'superadmin' || role === 'admin' || role === 'staff';
    const allTenants = role === 'superadmin' && isAllTenants;

    if (isOperator && !allTenants && !activeTenantId) return;

    initializedRef.current = false;
    lastSeenMapRef.current = {};

    const q = !isOperator
      ? query(collection(db, 'chats'), where('userId', '==', userProfile.uid))
      : allTenants
        ? collection(db, 'chats')
        : query(collection(db, 'chats'), where('tenantId', '==', activeTenantId));

    const unsub = onSnapshot(
      q,
      (snap) => {
        if (!initializedRef.current) {
          snap.docs.forEach((d) => {
            const data = d.data() as ChatThread;
            lastSeenMapRef.current[d.id] = data.updatedAt?.toMillis?.() ?? 0;
          });
          initializedRef.current = true;
          return;
        }

        let hasIncomingUpdate = false;

        snap.docChanges().forEach((change) => {
          if (change.type !== 'added' && change.type !== 'modified') return;
          const data = change.doc.data() as ChatThread;
          const updatedMs = data.updatedAt?.toMillis?.() ?? 0;
          const prevMs = lastSeenMapRef.current[change.doc.id] ?? 0;
          lastSeenMapRef.current[change.doc.id] = updatedMs;

          if (
            updatedMs > prevMs &&
            data.lastSenderId &&
            data.lastSenderId !== userProfile.uid &&
            !(data.readBy ?? []).includes(userProfile.uid)
          ) {
            hasIncomingUpdate = true;
            toast.info(tx('New message received', 'Pesan baru masuk'), {
              description: data.lastMessage,
            });

            if (
              browserPushEnabled &&
              typeof Notification !== 'undefined' &&
              Notification.permission === 'granted' &&
              document.visibilityState === 'hidden'
            ) {
              try {
                new Notification(tx('CameraRent — New Message', 'CameraRent — Pesan Baru'), {
                  body: data.lastMessage,
                  icon: '/favicon.svg',
                });
              } catch {
                // Ignore Notification constructor errors in restricted browsers
              }
            }
          }
        });

        if (hasIncomingUpdate) {
          void queryClient.invalidateQueries({ queryKey: ['sidebar-badges'] });
        }
      },
      () => {
        // Silent listener fallback
      }
    );

    return () => unsub();
  }, [activeTenantId, browserPushEnabled, isAllTenants, queryClient, tx, userProfile]);

  const toggleBrowserPush = async () => {
    if (typeof Notification === 'undefined') {
      toast.error(
        tx(
          'Browser notifications are not supported here.',
          'Notifikasi browser tidak didukung di perangkat ini.'
        )
      );
      return;
    }

    if (browserPushEnabled) {
      setBrowserPushEnabled(false);
      try {
        localStorage.setItem(BROWSER_NOTIF_KEY, 'false');
      } catch {
        // ignore
      }
      toast.info(tx('Browser notifications muted.', 'Notifikasi browser dimatikan.'));
      return;
    }

    const perm =
      Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission();

    if (perm === 'granted') {
      setBrowserPushEnabled(true);
      try {
        localStorage.setItem(BROWSER_NOTIF_KEY, 'true');
      } catch {
        // ignore
      }
      toast.success(tx('Browser notifications enabled.', 'Notifikasi browser diaktifkan.'));
    } else {
      toast.error(
        tx(
          'Notification permission denied by browser.',
          'Izin notifikasi ditolak oleh browser.'
        )
      );
    }
  };

  const items = useMemo<NotificationFeedItem[]>(() => {
    if (!userProfile) return [];
    const role = userProfile.role;
    const isOperator = role === 'superadmin' || role === 'admin' || role === 'staff';
    const list: NotificationFeedItem[] = [];

    if (!isOperator) {
      if (badges.overdueCount > 0) {
        list.push({
          id: 'user-overdue',
          title: tx('Overdue Rental Return', 'Pengembalian Terlambat'),
          description: tx(
            `${badges.overdueCount} rental(s) overdue. Return gear immediately to avoid extra fines.`,
            `${badges.overdueCount} sewa terlambat kembali. Segera kembalikan untuk menghindari denda tambahan.`
          ),
          href: '/bookings',
          severity: 'urgent',
        });
      }
      if (badges.bookings > badges.overdueCount) {
        const count = badges.bookings - badges.overdueCount;
        list.push({
          id: 'user-bookings',
          title: tx('Action Required on Bookings', 'Pesanan Perlu Tindakan'),
          description: tx(
            `${count} booking(s) need payment upload or gear handover confirmation.`,
            `${count} pesanan menunggu unggah bukti bayar atau konfirmasi kondisi alat.`
          ),
          href: '/bookings',
          severity: 'warning',
        });
      }
      if (badges.chat > 0) {
        list.push({
          id: 'user-chat',
          title: tx('Unread Support Messages', 'Pesan Bantuan Belum Dibaca'),
          description: tx(
            `${badges.chat} unread branch support conversation(s).`,
            `${badges.chat} percakapan dari cabang belum dibaca.`
          ),
          href: '/chat',
          severity: 'normal',
        });
      }
      if (badges.kyc > 0) {
        list.push({
          id: 'user-kyc',
          title: tx('KYC Verification Required', 'Verifikasi KYC Diperlukan'),
          description: tx(
            'Complete identity verification to unlock equipment checkout.',
            'Lengkapi verifikasi KTP/identitas agar dapat melakukan penyewaan alat.'
          ),
          href: '/kyc',
          severity: 'warning',
        });
      }
      return list;
    }

    if (badges.overdueCount > 0) {
      list.push({
        id: 'ops-overdue',
        title: tx('Overdue Equipment Alerts', 'Peringatan Alat Terlambat'),
        description: tx(
          `${badges.overdueCount} active rental(s) past due return.`,
          `${badges.overdueCount} pesanan melewati batas waktu pengembalian.`
        ),
        href: '/admin/bookings',
        severity: 'urgent',
      });
    }
    if (badges.bookings > 0) {
      list.push({
        id: 'ops-bookings',
        title: tx('Booking & Verification Queue', 'Antrean Booking & Verifikasi'),
        description: tx(
          `${badges.bookings} booking(s) pending verification, handover, or return.`,
          `${badges.bookings} booking perlu verifikasi pembayaran, serah terima, atau pengembalian.`
        ),
        href: '/admin/bookings',
        severity: 'normal',
      });
    }
    if (badges.logistics > 0) {
      list.push({
        id: 'ops-logistics',
        title: tx('Active Delivery / Pickup Tasks', 'Tugas Kurir Antar-Jemput'),
        description: tx(
          `${badges.logistics} delivery order(s) require courier progress updates.`,
          `${badges.logistics} pesanan antar-jemput aktif perlu pembaruan kurir.`
        ),
        href: '/admin/logistics',
        severity: 'normal',
      });
    }
    if (badges.members > 0) {
      list.push({
        id: 'ops-members',
        title: tx('Pending Member KYC Reviews', 'Menunggu Review KYC Member'),
        description: tx(
          `${badges.members} member(s) awaiting KYC approval.`,
          `${badges.members} member menunggu persetujuan KYC.`
        ),
        href: '/admin/members',
        severity: 'warning',
      });
    }
    if (badges.chat > 0) {
      list.push({
        id: 'ops-chat',
        title: tx('Unread Client Chats', 'Chat Klien Belum Dibaca'),
        description: tx(
          `${badges.chat} client thread(s) with unread messages.`,
          `${badges.chat} percakapan klien menunggu balasan.`
        ),
        href: '/admin/chat',
        severity: 'normal',
      });
    }
    return list;
  }, [badges, tx, userProfile]);

  return {
    items,
    totalCount: items.length,
    hasUrgent: items.some((i) => i.severity === 'urgent'),
    browserPushEnabled,
    toggleBrowserPush,
  };
}

