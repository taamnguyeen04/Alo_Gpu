import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import * as kaggleApi from '@/lib/kaggle-api'
import type {
  KaggleAccountRunningInfo,
  KaggleKernelStatus,
  KaggleQuota,
} from '@/lib/kaggle-types'
import { notificationService } from '@/lib/notifications'
import { useKaggleAutoRunnerStore } from '@/stores/kaggle-auto-runner-store'

function sanitizeFilename(name: string): string {
  return name.replace(/[/\\?%*:|"<>]/g, '_').trim()
}

export function readCachedGpuQuota(accountId: string): KaggleQuota | null {
  try {
    const raw = localStorage.getItem(`kaggle_quota_${accountId}`)
    if (!raw) return null
    const list = JSON.parse(raw) as KaggleQuota[]
    return list.find((q) => q.resource === 'GPU') ?? list[0] ?? null
  } catch {
    return null
  }
}

export function getEffectiveLogsDir(logsDir?: string, codeDir?: string): string {
  if (logsDir && logsDir.trim()) {
    return logsDir.trim().replace(/[\\/]+$/, '')
  }
  if (codeDir && codeDir.trim()) {
    return `${codeDir.trim().replace(/[\\/]+$/, '')}/logs`
  }
  return 'C:/Users/tam/Documents/AloGPU_Logs'
}

export function buildAutoRunnerLogPath(
  accountId: string,
  kernelRef: string,
  logsDir?: string,
  codeDir?: string
): string {
  const effectiveLogsDir = getEffectiveLogsDir(logsDir, codeDir)
  const safeAcc = sanitizeFilename(accountId)
  const slug = kernelRef.includes('/') ? kernelRef.split('/')[1] : kernelRef
  const safeSlug = sanitizeFilename(slug)
  const nowStr = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  return `${effectiveLogsDir}/${safeAcc}_${safeSlug}_${nowStr}.log`
}

export async function downloadAutoRunnerTaskLog(
  accountId: string,
  kernelRef: string,
  logsDir?: string,
  codeDir?: string
): Promise<kaggleApi.KaggleDownloadLogResult> {
  const defaultPath = buildAutoRunnerLogPath(accountId, kernelRef, logsDir, codeDir)
  return Promise.race([
    kaggleApi.downloadKaggleFullLog(accountId, kernelRef, defaultPath),
    new Promise<kaggleApi.KaggleDownloadLogResult>((_, reject) =>
      setTimeout(() => reject(new Error('Download log timeout')), 30000)
    ),
  ])
}

export function getAltKernelRefForOwner(
  kernelRef: string,
  expectedUsername?: string
): string | null {
  if (!expectedUsername || !kernelRef.includes('/')) return null
  const [owner, slug] = kernelRef.split('/', 2)
  if (!slug || owner.toLowerCase() === expectedUsername.toLowerCase()) {
    return null
  }
  return `${expectedUsername}/${slug}`
}

export function isKnownStatus(statusRes?: KaggleKernelStatus): statusRes is KaggleKernelStatus {
  if (!statusRes) return false
  const st = (statusRes.status || '').replace('KernelWorkerStatus.', '').toLowerCase().trim()
  return Boolean(st && st !== 'unknown' && st !== 'none')
}

export async function ensureTaskLogDownloaded(
  task: { logPath?: string; logBytes?: number; logLines?: number },
  accountId: string,
  kernelRef: string,
  logsDir?: string,
  codeDir?: string
): Promise<{
  logPath?: string
  logBytes?: number
  logLines?: number
  downloadedNow: boolean
}> {
  if (task.logPath) {
    return {
      logPath: task.logPath,
      logBytes: task.logBytes,
      logLines: task.logLines,
      downloadedNow: false,
    }
  }
  try {
    const dlRes = await downloadAutoRunnerTaskLog(
      accountId,
      kernelRef,
      logsDir,
      codeDir
    )
    return {
      logPath: dlRes.path,
      logBytes: dlRes.bytes,
      logLines: dlRes.lines,
      downloadedNow: true,
    }
  } catch (dlErr) {
    // eslint-disable-next-line no-console
    console.error(`Failed to auto-download log for ${kernelRef}:`, dlErr)
    return { downloadedNow: false }
  }
}

export function useKaggleAutoRunner() {
  const {
    config,
    tasks,
    isRunning,
    isPaused,
    updateTask,
    stopRunner,
  } = useKaggleAutoRunnerStore()

  const isBusyRef = useRef(false)
  const tasksRef = useRef(tasks)
  tasksRef.current = tasks

  const configRef = useRef(config)
  configRef.current = config

  const isRunningRef = useRef(isRunning)
  isRunningRef.current = isRunning

  const isPausedRef = useRef(isPaused)
  isPausedRef.current = isPaused

  useEffect(() => {
    if (!isRunning || isPaused) return

    const runTick = async () => {
      if (isBusyRef.current || !isRunningRef.current || isPausedRef.current) {
        return
      }

      isBusyRef.current = true
      try {
        const currentTasks = tasksRef.current
        const currentConfig = configRef.current

        // -------------------------------------------------------------------
        // 1. Check status of currently running tasks (Batch per account)
        // -------------------------------------------------------------------
        const activePollingTasks = currentTasks.filter(
          (t) =>
            (t.status === 'running' || t.status === 'launching') &&
            t.accountId &&
            t.kernelRef
        )

        // Resolve accountId -> Kaggle username map for self-healing mismatched kernelRef owners
        const accUsernameMap = new Map<string, string>()
        if (activePollingTasks.length > 0) {
          try {
            const allAccounts = await kaggleApi.listKaggleAccounts()
            for (const acc of allAccounts) {
              if (acc.username) {
                accUsernameMap.set(acc.id, acc.username)
              }
            }
          } catch {
            // non-fatal
          }
        }

        // Group active tasks by account to check in a single batch request
        const tasksByAccount = new Map<string, typeof activePollingTasks>()
        for (const task of activePollingTasks) {
          const accId = task.accountId!
          const list = tasksByAccount.get(accId) || []
          list.push(task)
          tasksByAccount.set(accId, list)
        }

        for (const [accId, accTasks] of tasksByAccount.entries()) {
          const expectedUsername = accUsernameMap.get(accId)
          const refSet = new Set<string>()
          for (const t of accTasks) {
            const kRef = t.kernelRef!
            refSet.add(kRef)
            const altRef = getAltKernelRefForOwner(kRef, expectedUsername)
            if (altRef) {
              refSet.add(altRef)
            }
          }
          const kernelRefs = Array.from(refSet)

          let statuses: KaggleKernelStatus[] = []
          try {
            statuses = await Promise.race([
              kaggleApi.getKaggleKernelStatuses(accId, kernelRefs),
              new Promise<KaggleKernelStatus[]>((_, reject) =>
                setTimeout(() => reject(new Error('Batch status timeout')), 30000)
              ),
            ])
          } catch (e) {
            // eslint-disable-next-line no-console
            console.error(`Error batch polling status for account ${accId}:`, e)
          }

          const statusMap = new Map<string, KaggleKernelStatus>()
          for (const s of statuses) {
            statusMap.set(s.kernel, s)
          }

          for (const task of accTasks) {
            let effectiveRef = task.kernelRef!
            const altRef = getAltKernelRefForOwner(effectiveRef, expectedUsername)

            let statusRes = statusMap.get(effectiveRef)
            if (!isKnownStatus(statusRes) && altRef) {
              const altStatusRes = statusMap.get(altRef)
              if (isKnownStatus(altStatusRes)) {
                statusRes = altStatusRes
                effectiveRef = altRef
              }
            }

            // Fallback to single check if batch didn't return a known status
            if (!isKnownStatus(statusRes)) {
              const candidates = altRef ? [altRef, effectiveRef] : [effectiveRef]
              for (const cand of candidates) {
                try {
                  const singleRes = await Promise.race([
                    kaggleApi.getKaggleKernelStatus(accId, cand),
                    new Promise<KaggleKernelStatus>((_, reject) =>
                      setTimeout(() => reject(new Error('Kernel status timeout')), 15000)
                    ),
                  ])
                  if (isKnownStatus(singleRes)) {
                    statusRes = singleRes
                    effectiveRef = cand
                    break
                  }
                } catch (e) {
                  // eslint-disable-next-line no-console
                  console.error(`Error polling status for ${cand}:`, e)
                }
              }
            }

            if (!statusRes) {
              continue
            }

            const healedPatch =
              effectiveRef !== task.kernelRef ? { kernelRef: effectiveRef } : {}

            const rawStatus = (statusRes.status || '')
              .replace('KernelWorkerStatus.', '')
              .toLowerCase()

            const isComplete =
              rawStatus.includes('complete') || rawStatus.includes('finished')
            const isError =
              rawStatus.includes('error') || rawStatus.includes('fail')
            const isCancelled = rawStatus.includes('cancel')

            if (isComplete || isError || isCancelled) {
              const logMeta = await ensureTaskLogDownloaded(
                task,
                accId,
                effectiveRef,
                currentConfig.logsDir,
                currentConfig.codeDir
              )
              const completedAt = new Date().toISOString()

              if (isComplete) {
                if (logMeta.downloadedNow && logMeta.logPath) {
                  toast.success(
                    `[Auto-Runner] Đã tải full log cho "${effectiveRef}" (${sanitizeFilename(accId)})!`,
                    { description: logMeta.logPath, duration: 6000 }
                  )
                }
                updateTask(task.id, {
                  ...healedPatch,
                  status: 'completed',
                  liveStatus: 'complete',
                  logPath: logMeta.logPath,
                  logBytes: logMeta.logBytes,
                  logLines: logMeta.logLines,
                  completedAt,
                })
                void notificationService.notify({
                  title: '✅ [Auto-Runner] Kernel đã chạy xong!',
                  body: `Kernel "${effectiveRef}" trên tài khoản "${accId}" đã hoàn thành thành công.${logMeta.logPath ? `\nLog đã lưu tại: ${logMeta.logPath}` : ''}`,
                  icon: 'success',
                })
              } else if (isError) {
                const errMsg =
                  statusRes.failure_message?.trim() ||
                  'Kernel gặp lỗi khi chạy trên Kaggle (xem chi tiết trong file log)'
                updateTask(task.id, {
                  ...healedPatch,
                  status: 'failed',
                  liveStatus: 'error',
                  error: errMsg,
                  logPath: logMeta.logPath,
                  logBytes: logMeta.logBytes,
                  logLines: logMeta.logLines,
                  completedAt,
                })
                toast.error(
                  `[Auto-Runner] Kernel "${effectiveRef}" trên ${accId} thất bại!`,
                  {
                    description: logMeta.logPath
                      ? `${errMsg}\nLog đã lưu: ${logMeta.logPath}`
                      : errMsg,
                    duration: 8000,
                  }
                )
                void notificationService.notify({
                  title: '❌ [Auto-Runner] Kernel thất bại',
                  body: `Kernel "${effectiveRef}" trên "${accId}" gặp lỗi: ${errMsg}${logMeta.logPath ? `\nLog đã lưu tại: ${logMeta.logPath}` : ''}`,
                  icon: 'error',
                })
              } else {
                updateTask(task.id, {
                  ...healedPatch,
                  status: 'cancelled',
                  liveStatus: 'cancelled',
                  error:
                    'Kernel đã bị dừng / hủy hoặc hết giới hạn thời gian session (12h) trên Kaggle',
                  logPath: logMeta.logPath,
                  logBytes: logMeta.logBytes,
                  logLines: logMeta.logLines,
                  completedAt,
                })
                toast.warning(
                  `[Auto-Runner] Kernel "${effectiveRef}" đã dừng / hết phiên 12h trên Kaggle!`,
                  {
                    description: logMeta.logPath
                      ? `Đã tải log về: ${logMeta.logPath}`
                      : undefined,
                    duration: 7000,
                  }
                )
                void notificationService.notify({
                  title: '⚠️ [Auto-Runner] Kernel đã dừng / hết phiên',
                  body: `Kernel "${effectiveRef}" trên "${accId}" đã dừng hoặc hết giới hạn session.${logMeta.logPath ? `\nLog đã lưu tại: ${logMeta.logPath}` : ''}`,
                  icon: 'warning',
                })
              }
            } else {
              // Active on Kaggle: queued, running, starting, preparing (or unknown)
              const cleanStatus = rawStatus.replace(/[^a-z0-9_-]/g, '')
              const isActivelyRunning =
                cleanStatus !== 'queued' &&
                cleanStatus !== 'starting' &&
                cleanStatus !== 'preparing'
              const runningStartedPatch =
                isActivelyRunning && !task.runningStartedAt
                  ? { runningStartedAt: new Date().toISOString() }
                  : {}
              if (
                task.status !== 'running' ||
                task.liveStatus !== cleanStatus ||
                Object.keys(healedPatch).length > 0 ||
                Object.keys(runningStartedPatch).length > 0
              ) {
                updateTask(task.id, {
                  ...healedPatch,
                  ...runningStartedPatch,
                  status: 'running',
                  liveStatus: cleanStatus,
                })
              }
            }
          }
        }

        // -------------------------------------------------------------------
        // 2. Dispatch pending tasks to accounts with free GPU slots
        // -------------------------------------------------------------------
        const hasPendingTasks = tasksRef.current.some((t) => t.status === 'pending')
        if (
          hasPendingTasks &&
          currentConfig.selectedAccounts.length > 0 &&
          currentConfig.codeDir.trim()
        ) {
          const maxSessions = currentConfig.maxSessionsPerAccount || 2

          // Fetch remote running counts for all selected accounts
          let runningInfoList: KaggleAccountRunningInfo[] = []
          try {
            runningInfoList = await kaggleApi.getKaggleAccountsRunningInfo(
              currentConfig.selectedAccounts
            )
          } catch {
            runningInfoList = []
          }

          const remoteCountMap = new Map<string, number>()
          for (const info of runningInfoList) {
            const occupied = (info.running_count || 0) + (info.queued_count || 0)
            remoteCountMap.set(info.account_id, occupied)
          }

          // Self-Healing Reconciliation:
          // 1. Gather all kernel refs actively confirmed by Kaggle as running/queued on GPU
          const remoteActiveKernels = new Set<string>()
          for (const info of runningInfoList) {
            for (const k of info.kernels || []) {
              remoteActiveKernels.add(k)
            }
          }

          // 2. If a local task was prematurely marked as 'completed' or 'queued', but Kaggle confirms
          // it is actively running on GPU right now, restore it to 'running'!
          for (const task of tasksRef.current) {
            if (task.kernelRef && remoteActiveKernels.has(task.kernelRef)) {
              if (task.status !== 'running') {
                updateTask(task.id, {
                  status: 'running',
                  completedAt: undefined,
                  liveStatus: 'running',
                })
              }
            }
          }

          // Fresh snapshot of tasks after status updates
          let activeTasks = tasksRef.current

          const queueToDispatch: Array<{
            task: (typeof activeTasks)[number]
            accId: string
          }> = []

          // Round-robin slot allocation across selected accounts:
          // Vòng 1: Mỗi tài khoản được chọn sẽ nhận trước 1 tác vụ (nếu còn slot trống và đủ quota 12h)
          // Vòng 2: Sau khi tất cả tài khoản đều đã có 1 tác vụ, quay lại tài khoản đầu tiên để nhận tác vụ thứ 2 (tối đa min(maxSessions, floor(remaining_hours / 12)))
          const currentJobsMap = new Map<string, number>()
          const effectiveMaxMap = new Map<string, number>()
          const nowMs = Date.now()

          for (const accId of currentConfig.selectedAccounts) {
            const localActiveCount = activeTasks.filter(
              (t) =>
                t.accountId === accId &&
                (t.status === 'running' || t.status === 'launching')
            ).length
            const remoteCount = remoteCountMap.get(accId) ?? 0
            currentJobsMap.set(accId, Math.max(localActiveCount, remoteCount))

            // Resolve GPU quota (refresh if missing or past reset time)
            let gpuQuota = readCachedGpuQuota(accId)
            const refreshMs = gpuQuota?.refresh_at
              ? new Date(gpuQuota.refresh_at).getTime()
              : NaN
            const isStale = !gpuQuota || (!Number.isNaN(refreshMs) && refreshMs <= nowMs)
            if (isStale) {
              try {
                const freshList = await Promise.race([
                  kaggleApi.getKaggleQuota(accId),
                  new Promise<KaggleQuota[]>((_, reject) =>
                    setTimeout(() => reject(new Error('Quota timeout')), 10000)
                  ),
                ])
                localStorage.setItem(`kaggle_quota_${accId}`, JSON.stringify(freshList))
                gpuQuota =
                  freshList.find((q) => q.resource === 'GPU') ?? freshList[0] ?? null
              } catch {
                // Keep cached quota if refresh fails
              }
            }

            if (gpuQuota) {
              const quotaSessions = Math.floor(Math.max(0, gpuQuota.remaining_hours) / 12)
              effectiveMaxMap.set(accId, Math.min(maxSessions, quotaSessions))
            } else {
              effectiveMaxMap.set(accId, maxSessions)
            }
          }

          for (let slot = 0; slot < maxSessions; slot++) {
            for (const accId of currentConfig.selectedAccounts) {
              const currentJobs = currentJobsMap.get(accId) ?? 0
              const accMax = effectiveMaxMap.get(accId) ?? maxSessions
              if (currentJobs <= slot && currentJobs < accMax) {
                const nextPending = activeTasks.find((t) => t.status === 'pending')
                if (!nextPending) {
                  break
                }

                queueToDispatch.push({ task: nextPending, accId })
                currentJobsMap.set(accId, currentJobs + 1)

                // Update local snapshot so next loop doesn't re-pick
                activeTasks = activeTasks.map((t) =>
                  t.id === nextPending.id
                    ? {
                        ...t,
                        status: 'launching' as const,
                        accountId: accId,
                        startedAt: new Date().toISOString(),
                      }
                    : t
                )
              }
            }

            if (!activeTasks.some((t) => t.status === 'pending')) {
              break
            }
          }

          // Process queue sequentially with safe time interval between commands
          const delaySec = Math.max(1, currentConfig.dispatchDelaySeconds ?? 8)

          for (let i = 0; i < queueToDispatch.length; i++) {
            if (!isRunningRef.current || isPausedRef.current) {
              break
            }

            const { task: targetTask, accId: targetAcc } = queueToDispatch[i]

            // If this is NOT the first command in this batch, wait delaySec before launching!
            if (i > 0) {
              toast.info(
                `[Auto-Runner] Giãn cách an toàn: Chờ ${delaySec}s trước khi kích hoạt lệnh tiếp theo...`
              )
              await new Promise((r) => setTimeout(r, delaySec * 1000))
              if (!isRunningRef.current || isPausedRef.current) {
                break
              }
            }

            // Mark task as launching in store
            updateTask(targetTask.id, {
              status: 'launching',
              accountId: targetAcc,
              startedAt: new Date().toISOString(),
            })

            toast.info(
              `[Auto-Runner] Đang đẩy lệnh lên ${targetAcc}: "${targetTask.command.slice(0, 60)}..."`
            )

            try {
              const execRes = await kaggleApi.runKaggleAccountCommand(
                targetAcc,
                currentConfig.codeDir,
                targetTask.command
              )

              if (execRes.success && execRes.exit_code === 0) {
                const kernelRef = execRes.kernel_ref || undefined

                // Immediately fetch actual Kaggle session status
                let initialLiveStatus = 'queued'
                if (kernelRef) {
                  try {
                    const stRes = await kaggleApi.getKaggleKernelStatus(
                      targetAcc,
                      kernelRef
                    )
                    const raw = (stRes.status || '')
                      .replace('KernelWorkerStatus.', '')
                      .toLowerCase()
                      .trim()
                    if (raw) initialLiveStatus = raw
                  } catch {
                    // fallback to queued
                  }
                }

                const isInitialRunning =
                  initialLiveStatus !== 'queued' &&
                  initialLiveStatus !== 'starting' &&
                  initialLiveStatus !== 'preparing'

                updateTask(targetTask.id, {
                  status: 'running',
                  liveStatus: initialLiveStatus,
                  ...(isInitialRunning ? { runningStartedAt: new Date().toISOString() } : {}),
                  kernelRef,
                  output: execRes.stdout,
                })

                toast.success(
                  `🚀 [Auto-Runner] Đã kích hoạt chạy trên Kaggle (${targetAcc})!`,
                  {
                    description: kernelRef || targetTask.command,
                    duration: 6000,
                  }
                )
              } else {
                const errText =
                  execRes.stderr.trim() ||
                  execRes.stdout.trim() ||
                  `Lệnh kết thúc với mã lỗi ${execRes.exit_code}`

                updateTask(targetTask.id, {
                  status: 'failed',
                  error: errText,
                  output: execRes.stdout,
                  completedAt: new Date().toISOString(),
                })

                toast.error(
                  `[Auto-Runner] Đẩy lệnh lên ${targetAcc} thất bại!`,
                  {
                    description: errText.slice(0, 160),
                  }
                )
              }
            } catch (cmdErr) {
              updateTask(targetTask.id, {
                status: 'failed',
                error: String(cmdErr),
                completedAt: new Date().toISOString(),
              })
              toast.error(`[Auto-Runner] Lỗi thực thi lệnh: ${cmdErr}`)
            }
          }
        }

        // -------------------------------------------------------------------
        // 3. Check if all tasks in queue are finished
        // -------------------------------------------------------------------
        const latestTasks = tasksRef.current
        if (
          latestTasks.length > 0 &&
          latestTasks.every(
            (t) =>
              t.status === 'completed' ||
              t.status === 'failed' ||
              t.status === 'cancelled'
          )
        ) {
          stopRunner({ cancelRunningTasks: false })
          toast.success(
            '🎉 [Auto-Runner] Đã hoàn thành toàn bộ danh sách lệnh trong hàng đợi!',
            { duration: 10000 }
          )
          void notificationService.notify({
            title: '🎉 [Auto-Runner] Hoàn thành hàng đợi!',
            body: 'Tất cả các lệnh trong hàng đợi đã hoàn tất quá trình chạy và lưu log.',
            icon: 'success',
          })
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('Error in Auto-Runner tick:', err)
      } finally {
        isBusyRef.current = false
      }
    }

    // Trigger tick immediately upon starting/unpausing instead of waiting for pollIntervalMs (e.g. 5 minutes)
    void runTick()

    const intervalId = setInterval(() => {
      void runTick()
    }, config.pollIntervalMs || 12000)

    return () => clearInterval(intervalId)
  }, [isRunning, isPaused, config.pollIntervalMs, updateTask, stopRunner])
}
