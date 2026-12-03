import { useEffect, useMemo, useRef } from 'react'
import { toast } from 'sonner'
import { notificationService } from '@/lib/notifications'
import {
  useKaggleAccounts,
  useKaggleKernels,
  useKaggleKernelStatuses,
} from '@/hooks/use-kaggle'
import { useKaggleStore } from '@/stores/kaggle-store'

const RUNNING_SUBSTRINGS = ['running', 'queued', 'starting', 'preparing']

function isRunningOrQueued(status: string): boolean {
  const s = status.toLowerCase()
  return RUNNING_SUBSTRINGS.some((sub) => s.includes(sub))
}

export async function sendTestNotification() {
  await notificationService.init()
  await notificationService.notify({
    title: '🔔 AloGPU - Kiểm tra thông báo',
    body: 'Hệ thống thông báo Windows hoạt động tốt! Bạn sẽ nhận được thông báo khi Kaggle kernel chạy xong hoặc gặp lỗi.',
    icon: 'info',
  })
  toast.success('Đã gửi thông báo kiểm tra đến Windows!')
}

export function useKaggleStatusWatcher() {
  const { currentAccountId } = useKaggleStore()
  const { data: accounts } = useKaggleAccounts()

  const managedAccounts = (accounts || []).filter((a) => a.source === 'managed')
  const activeAccount =
    managedAccounts.find((a) => a.id === (currentAccountId ?? '')) ??
    managedAccounts.find((a) => a.is_active_global) ??
    managedAccounts[0]

  const accountId = activeAccount?.id ?? null

  const { data: kernels } = useKaggleKernels(accountId || undefined)
  const kernelRefs = useMemo(
    () => (kernels ?? []).map((k) => k.ref),
    [kernels]
  )

  // Statuses query automatically polls every 10s while any kernel is running
  const { data: statuses } = useKaggleKernelStatuses(
    accountId || undefined,
    kernelRefs,
    { enabled: Boolean(accountId && kernelRefs.length > 0) }
  )

  // Store last known status for each kernel to detect transitions
  const lastStatusesRef = useRef<Map<string, string>>(new Map())
  const kernelTitleMap = useRef<Map<string, string>>(new Map())

  // Update kernel titles
  useEffect(() => {
    if (kernels) {
      for (const k of kernels) {
        kernelTitleMap.current.set(k.ref, k.title || k.ref)
      }
    }
  }, [kernels])

  // Detect state transitions
  useEffect(() => {
    if (!statuses || statuses.length === 0) return

    for (const item of statuses) {
      const kernelRef = item.kernel
      const rawStatus = (item.status || '').replace('KernelWorkerStatus.', '').toLowerCase()
      const prevStatus = lastStatusesRef.current.get(kernelRef)
      const kernelTitle = kernelTitleMap.current.get(kernelRef) || kernelRef

      // If we previously tracked this kernel and it was running or queued
      if (prevStatus && isRunningOrQueued(prevStatus)) {
        if (rawStatus.includes('complete') || rawStatus.includes('finished')) {
          // Kernel finished running!
          void notificationService.notifyKaggleKernelComplete(kernelRef, kernelTitle)
          toast.success(`Kernel "${kernelTitle}" đã hoàn thành!`, {
            description: 'File output và logs đã sẵn sàng để xem và tải về.',
            duration: 8000,
          })
        } else if (rawStatus.includes('error') || rawStatus.includes('fail')) {
          // Kernel error
          void notificationService.notifyKaggleKernelError(
            kernelRef,
            item.failure_message,
            kernelTitle
          )
          toast.error(`Kernel "${kernelTitle}" thất bại!`, {
            description: item.failure_message || 'Kernel gặp lỗi trong quá trình thực thi.',
            duration: 10000,
          })
        } else if (rawStatus.includes('cancel')) {
          // Kernel cancelled
          void notificationService.notifyKaggleKernelCancelled(kernelRef, kernelTitle)
          toast.warning(`Kernel "${kernelTitle}" đã bị hủy!`, {
            duration: 6000,
          })
        }
      }

      // Record current status for next check
      lastStatusesRef.current.set(kernelRef, rawStatus)
    }
  }, [statuses])

  // Helper to trigger test notification
  const sendTestNotification = async () => {
    await notificationService.init()
    await notificationService.notify({
      title: '🔔 AloGPU - Kiểm tra thông báo',
      body: 'Hệ thống thông báo Windows hoạt động tốt! Bạn sẽ nhận được thông báo khi Kaggle kernel chạy xong hoặc gặp lỗi.',
      icon: 'info',
    })
    toast.success('Đã gửi thông báo kiểm tra đến Windows!')
  }

  return {
    sendTestNotification,
    activeAccount,
  }
}
