import { useEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import {
  ArrowDown,
  ArrowUp,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FileCode,
  FileText,
  FolderOpen,
  HelpCircle,
  Info,
  ListPlus,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Trash2,
  Zap,
} from 'lucide-react'
import { toast } from 'sonner'
import * as kaggleApi from '@/lib/kaggle-api'
import type { AutoRunnerTask, KaggleQuota } from '@/lib/kaggle-types'
import {
  kaggleKeys,
  useKaggleAccounts,
  useKaggleAccountsRunningInfo,
} from '@/hooks/use-kaggle'
import {
  downloadAutoRunnerTaskLog,
  ensureTaskLogDownloaded,
  getAltKernelRefForOwner,
  isKnownStatus,
  readCachedGpuQuota,
} from '@/hooks/use-kaggle-auto-runner'
import { sendTestNotification } from '@/hooks/use-kaggle-status-watcher'
import { useKaggleAutoRunnerStore } from '@/stores/kaggle-auto-runner-store'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { cn } from '@/lib/utils'
import { TaskDetailsDialog } from './components/task-details-dialog'

const KAGGLE_SESSION_LIMIT_MS = 12 * 3600 * 1000

function formatDurationCompact(ms: number): string {
  if (ms <= 0) return '00:00:00'
  const totalSec = Math.floor(ms / 1000)
  const days = Math.floor(totalSec / 86400)
  const hours = Math.floor((totalSec % 86400) / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  if (days > 0) {
    return `${days}d ${hours}h ${pad(mins)}m`
  }
  return `${pad(hours)}:${pad(mins)}:${pad(secs)}`
}

function getSessionTimeInfo(startedAt: string | undefined, nowMs: number) {
  if (!startedAt) return null
  const startMs = new Date(startedAt).getTime()
  if (Number.isNaN(startMs)) return null
  const elapsedMs = Math.max(0, nowMs - startMs)
  const remainingMs = Math.max(0, KAGGLE_SESSION_LIMIT_MS - elapsedMs)
  return {
    elapsedText: formatDurationCompact(elapsedMs),
    remainingText: formatDurationCompact(remainingMs),
    isNearLimit: remainingMs > 0 && remainingMs <= 30 * 60 * 1000,
    isOverLimit: remainingMs === 0,
  }
}

export function KaggleAutoRunnerPage() {
  const {
    config,
    tasks,
    isRunning,
    isPaused,
    setConfig,
    addTasks,
    removeTask,
    retryTask,
    cancelTask,
    cancelAllActiveTasks,
    resetAllToPending,
    clearTasks,
    updateTask,
    startRunner,
    pauseRunner,
    stopRunner,
    moveTask,
  } = useKaggleAutoRunnerStore()

  const queryClient = useQueryClient()
  const [commandsInput, setCommandsInput] = useState('')
  const [filterTab, setFilterTab] = useState<'all' | 'pending' | 'queued' | 'running' | 'completed' | 'failed'>('all')
  const [showSetup, setShowSetup] = useState(true)
  const [selectedTask, setSelectedTask] = useState<AutoRunnerTask | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [quotaVersion, setQuotaVersion] = useState(0)
  const [isRefreshingQuotas, setIsRefreshingQuotas] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const { data: accounts = [] } = useKaggleAccounts()
  const managedAccounts = useMemo(
    () => accounts.filter((a) => a.source === 'managed'),
    [accounts]
  )

  const accountIds = useMemo(
    () => managedAccounts.map((a) => a.id),
    [managedAccounts]
  )

  const hasActiveRunningTasks = useMemo(
    () =>
      tasks.some(
        (t) =>
          t.status === 'running' &&
          t.liveStatus !== 'queued' &&
          t.liveStatus !== 'starting' &&
          t.liveStatus !== 'preparing' &&
          Boolean(t.runningStartedAt || t.startedAt)
      ),
    [tasks]
  )

  // Live ticker: 1s when sessions are running, 30s otherwise for quota reset countdowns
  useEffect(() => {
    const intervalMs = hasActiveRunningTasks ? 1000 : 30000
    const id = setInterval(() => setNowMs(Date.now()), intervalMs)
    return () => clearInterval(id)
  }, [hasActiveRunningTasks])

  const quotaMap = useMemo(() => {
    const map = new Map<string, KaggleQuota>()
    for (const acc of managedAccounts) {
      const q = readCachedGpuQuota(acc.id)
      if (q) {
        map.set(acc.id, q)
      }
    }
    return map
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [managedAccounts, quotaVersion])

  const allocationSummary = useMemo(() => {
    let accountsWithQuota = 0
    let totalRemainingHours = 0
    let totalFullSessions = 0
    let earliestResetMs: number | null = null

    for (const accId of config.selectedAccounts) {
      const q = quotaMap.get(accId)
      if (!q) continue
      accountsWithQuota++
      const rem = Math.max(0, q.remaining_hours)
      totalRemainingHours += rem
      totalFullSessions += Math.floor(rem / 12)
      if (q.refresh_at) {
        const ms = new Date(q.refresh_at).getTime()
        if (!Number.isNaN(ms) && ms > nowMs) {
          if (earliestResetMs === null || ms < earliestResetMs) {
            earliestResetMs = ms
          }
        }
      }
    }

    return {
      accountsWithQuota,
      totalRemainingHours,
      totalFullSessions,
      remainderHours: totalRemainingHours - totalFullSessions * 12,
      earliestResetMs,
    }
  }, [config.selectedAccounts, quotaMap, nowMs])

  const handleRefreshAllQuotas = async () => {
    if (managedAccounts.length === 0) return
    setIsRefreshingQuotas(true)
    const toastId = toast.loading(
      `Đang cập nhật GPU quota cho ${managedAccounts.length} tài khoản...`
    )
    let okCount = 0
    try {
      const batchSize = 5
      for (let i = 0; i < managedAccounts.length; i += batchSize) {
        const batch = managedAccounts.slice(i, i + batchSize)
        await Promise.all(
          batch.map(async (acc) => {
            try {
              const quota = await kaggleApi.getKaggleQuota(acc.id)
              localStorage.setItem(`kaggle_quota_${acc.id}`, JSON.stringify(quota))
              queryClient.setQueryData(kaggleKeys.quota(acc.id), quota)
              okCount++
            } catch {
              // skip failed account
            }
          })
        )
      }
      setQuotaVersion((v) => v + 1)
      toast.success(
        `Đã cập nhật quota cho ${okCount}/${managedAccounts.length} tài khoản!`,
        { id: toastId }
      )
    } catch (err) {
      toast.error(`Lỗi khi cập nhật quota: ${err}`, { id: toastId })
    } finally {
      setIsRefreshingQuotas(false)
    }
  }

  // Live running counts on remote accounts
  const { data: runningInfo = [] } = useKaggleAccountsRunningInfo(accountIds)
  const remoteInfoMap = useMemo(() => {
    const map = new Map<string, { running_count: number; queued_count: number }>()
    for (const info of runningInfo) {
      map.set(info.account_id, {
        running_count: info.running_count,
        queued_count: info.queued_count,
      })
    }
    return map
  }, [runningInfo])

  // Stats
  const stats = useMemo(() => {
    const total = tasks.length
    const pending = tasks.filter((t) => t.status === 'pending').length
    const queued = tasks.filter(
      (t) => t.status === 'running' && t.liveStatus === 'queued'
    ).length
    const running = tasks.filter(
      (t) =>
        (t.status === 'running' && t.liveStatus !== 'queued') ||
        t.status === 'launching'
    ).length
    const completed = tasks.filter((t) => t.status === 'completed').length
    const failed = tasks.filter(
      (t) => t.status === 'failed' || t.status === 'cancelled'
    ).length
    return { total, pending, queued, running, completed, failed }
  }, [tasks])

  // Filtered tasks
  const filteredTasks = useMemo(() => {
    if (filterTab === 'all') return tasks
    if (filterTab === 'pending') return tasks.filter((t) => t.status === 'pending')
    if (filterTab === 'queued')
      return tasks.filter((t) => t.status === 'running' && t.liveStatus === 'queued')
    if (filterTab === 'running')
      return tasks.filter(
        (t) =>
          (t.status === 'running' && t.liveStatus !== 'queued') ||
          t.status === 'launching'
      )
    if (filterTab === 'completed') return tasks.filter((t) => t.status === 'completed')
    if (filterTab === 'failed')
      return tasks.filter((t) => t.status === 'failed' || t.status === 'cancelled')
    return tasks
  }, [tasks, filterTab])

  // Folder Pickers
  const handlePickCodeDir = async () => {
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: 'Chọn thư mục chứa mã nguồn (Code Directory)',
      })
      if (typeof picked === 'string' && picked) {
        setConfig({ codeDir: picked })
        toast.success('Đã cập nhật thư mục code')
      }
    } catch (err) {
      toast.error(`Không thể chọn thư mục: ${err}`)
    }
  }

  const handlePickLogsDir = async () => {
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: 'Chọn thư mục tự động lưu Log khi train xong',
      })
      if (typeof picked === 'string' && picked) {
        setConfig({ logsDir: picked })
        toast.success('Đã cập nhật thư mục lưu log')
      }
    } catch (err) {
      toast.error(`Không thể chọn thư mục: ${err}`)
    }
  }

  // Account toggle
  const handleToggleAccount = (accId: string, checked: boolean) => {
    const current = new Set(config.selectedAccounts)
    if (checked) {
      current.add(accId)
    } else {
      current.delete(accId)
    }
    setConfig({ selectedAccounts: Array.from(current) })
  }

  const handleSelectAllAccounts = () => {
    setConfig({ selectedAccounts: managedAccounts.map((a) => a.id) })
  }

  const handleDeselectAllAccounts = () => {
    setConfig({ selectedAccounts: [] })
  }

  // Add commands to queue
  const handleAddCommands = () => {
    if (!commandsInput.trim()) {
      toast.error('Vui lòng nhập ít nhất một lệnh vào ô chứa lệnh')
      return
    }
    addTasks(commandsInput)
    setCommandsInput('')
    toast.success('Đã thêm các lệnh vào hàng đợi thành công!')
  }

  // Import from text file
  const handleImportFile = async () => {
    try {
      const picked = await openDialog({
        directory: false,
        multiple: false,
        filters: [{ name: 'Script/Command File', extensions: ['txt', 'sh', 'bat', 'cmd'] }],
        title: 'Chọn file chứa danh sách lệnh',
      })
      if (typeof picked === 'string' && picked) {
        // Read file contents via fetch or standard text
        const response = await fetch(`asset://localhost/${picked}`)
        const text = await response.text()
        if (text) {
          addTasks(text)
          toast.success(`Đã nhập danh sách lệnh từ file ${picked}`)
        }
      }
    } catch (err) {
      toast.error(`Không thể đọc file: ${err}`)
    }
  }

  // Controls
  const handleStart = () => {
    if (!config.codeDir.trim()) {
      toast.error('Chưa chọn thư mục chứa code! Vui lòng chọn ở phần Cấu hình.')
      setShowSetup(true)
      return
    }
    if (config.selectedAccounts.length === 0) {
      toast.error('Chưa chọn tài khoản Kaggle nào để chạy! Vui lòng tích chọn ít nhất 1 account.')
      setShowSetup(true)
      return
    }
    if (stats.pending === 0 && stats.running === 0) {
      toast.info('Hàng đợi hiện không có lệnh nào đang chờ (Pending). Vui lòng thêm lệnh mới.')
      return
    }
    startRunner()
    toast.success('Hàng đợi Auto-Runner đã bắt đầu kích hoạt! Bạn có thể treo máy an tâm.')
  }

  const handleOpenLogFile = async (path: string) => {
    try {
      await kaggleApi.openPathInSystem(path)
    } catch (e) {
      toast.error(`Không thể mở file: ${e}`)
    }
  }

  const [downloadingTaskId, setDownloadingTaskId] = useState<string | null>(null)
  const handleDownloadTaskLog = async (task: AutoRunnerTask) => {
    if (!task.accountId || !task.kernelRef) return
    setDownloadingTaskId(task.id)
    const toastId = toast.loading(`Đang tải file log cho "${task.kernelRef}"...`)
    try {
      const expectedUsername = managedAccounts.find((a) => a.id === task.accountId)?.username
      const altRef = getAltKernelRefForOwner(task.kernelRef, expectedUsername)
      let effectiveRef = task.kernelRef
      let dl
      try {
        dl = await downloadAutoRunnerTaskLog(
          task.accountId,
          task.kernelRef,
          config.logsDir,
          config.codeDir
        )
      } catch (firstErr) {
        if (!altRef) throw firstErr
        dl = await downloadAutoRunnerTaskLog(
          task.accountId,
          altRef,
          config.logsDir,
          config.codeDir
        )
        effectiveRef = altRef
      }
      updateTask(task.id, {
        ...(effectiveRef !== task.kernelRef ? { kernelRef: effectiveRef } : {}),
        logPath: dl.path,
        logBytes: dl.bytes,
        logLines: dl.lines,
      })
      toast.success(`Đã tải xong file log (${(dl.bytes / 1024).toFixed(1)} KB)!`, { id: toastId })
    } catch (err) {
      toast.error(`Không thể tải log: ${err}`, { id: toastId })
    } finally {
      setDownloadingTaskId(null)
    }
  }

  const [isSyncing, setIsSyncing] = useState(false)
  const handleSyncStatus = async () => {
    setIsSyncing(true)
    const toastId = toast.loading('Đang kiểm tra và đồng bộ trạng thái mới nhất từ Kaggle...')
    try {
      const accUsernameMap = new Map<string, string>()
      for (const acc of managedAccounts) {
        if (acc.username) {
          accUsernameMap.set(acc.id, acc.username)
        }
      }

      // 1. Fetch live running kernels across all accounts
      const runningInfo = await kaggleApi.getKaggleAccountsRunningInfo(accountIds)
      const remoteActiveKernels = new Set<string>()
      for (const info of runningInfo) {
        for (const k of info.kernels || []) {
          remoteActiveKernels.add(k)
        }
      }

      let restoredCount = 0
      let completedCount = 0
      let downloadedLogsCount = 0

      // 2. Check each task that has kernelRef
      for (const t of tasks) {
        if (!t.kernelRef || !t.accountId) continue

        const expectedUsername = accUsernameMap.get(t.accountId)
        const altRef = getAltKernelRefForOwner(t.kernelRef, expectedUsername)

        // If Kaggle confirms this kernel is actively running on GPU right now
        const activeMatchedRef = remoteActiveKernels.has(t.kernelRef)
          ? t.kernelRef
          : altRef && remoteActiveKernels.has(altRef)
            ? altRef
            : null

        if (activeMatchedRef) {
          if (t.status !== 'running' || activeMatchedRef !== t.kernelRef) {
            updateTask(t.id, {
              ...(activeMatchedRef !== t.kernelRef ? { kernelRef: activeMatchedRef } : {}),
              status: 'running',
              completedAt: undefined,
              liveStatus: 'running',
            })
            if (t.status !== 'running') restoredCount++
          }
          continue
        }

        // If local status is running/launching, check its real status on Kaggle (with owner self-heal)
        if (t.status === 'running' || t.status === 'launching') {
          let effectiveRef = t.kernelRef
          let res: Awaited<ReturnType<typeof kaggleApi.getKaggleKernelStatus>> | undefined
          const candidates = altRef ? [t.kernelRef, altRef] : [t.kernelRef]
          for (const cand of candidates) {
            try {
              const candRes = await kaggleApi.getKaggleKernelStatus(t.accountId, cand)
              if (isKnownStatus(candRes)) {
                res = candRes
                effectiveRef = cand
                break
              }
            } catch {
              // try next candidate
            }
          }

          if (!res) continue

          const healedPatch = effectiveRef !== t.kernelRef ? { kernelRef: effectiveRef } : {}
          const st = (res.status || '').replace('KernelWorkerStatus.', '').toLowerCase()
          const isComplete = st.includes('complete') || st.includes('finished')
          const isError = st.includes('error') || st.includes('fail')
          const isCancelled = st.includes('cancel')

          if (isComplete || isError || isCancelled) {
            const logMeta = await ensureTaskLogDownloaded(
              t,
              t.accountId,
              effectiveRef,
              config.logsDir,
              config.codeDir
            )
            if (logMeta.downloadedNow) {
              downloadedLogsCount++
            }
            const completedAt = new Date().toISOString()

            if (isComplete) {
              updateTask(t.id, {
                ...healedPatch,
                status: 'completed',
                liveStatus: 'complete',
                logPath: logMeta.logPath,
                logBytes: logMeta.logBytes,
                logLines: logMeta.logLines,
                completedAt,
              })
            } else if (isError) {
              updateTask(t.id, {
                ...healedPatch,
                status: 'failed',
                liveStatus: 'error',
                error:
                  res.failure_message?.trim() ||
                  'Kernel gặp lỗi khi chạy trên Kaggle (xem chi tiết trong file log)',
                logPath: logMeta.logPath,
                logBytes: logMeta.logBytes,
                logLines: logMeta.logLines,
                completedAt,
              })
            } else {
              updateTask(t.id, {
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
            }
            completedCount++
          } else if (Object.keys(healedPatch).length > 0) {
            updateTask(t.id, healedPatch)
          }
        } else if (
          (t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled') &&
          !t.logPath
        ) {
          // If already finished but missing log file -> auto-download log!
          const candidates = altRef ? [t.kernelRef, altRef] : [t.kernelRef]
          for (const cand of candidates) {
            const logMeta = await ensureTaskLogDownloaded(
              t,
              t.accountId,
              cand,
              config.logsDir,
              config.codeDir
            )
            if (logMeta.downloadedNow && logMeta.logPath) {
              updateTask(t.id, {
                ...(cand !== t.kernelRef ? { kernelRef: cand } : {}),
                logPath: logMeta.logPath,
                logBytes: logMeta.logBytes,
                logLines: logMeta.logLines,
              })
              downloadedLogsCount++
              break
            }
          }
        }
      }

      if (restoredCount > 0) {
        toast.success(
          `Đã đối soát xong! Phục hồi ${restoredCount} lệnh đang train thật trên Kaggle về trạng thái "Đang train GPU"!`,
          { id: toastId, duration: 6000 }
        )
      } else if (completedCount > 0 || downloadedLogsCount > 0) {
        toast.success(
          `Đã cập nhật: ${completedCount} lệnh hoàn tất, tự động tải về ${downloadedLogsCount} file log!`,
          { id: toastId }
        )
      } else {
        toast.success('Đã hoàn tất đồng bộ trạng thái chính xác với Kaggle!', { id: toastId })
      }
    } catch (e) {
      toast.error(`Lỗi khi đồng bộ: ${e}`, { id: toastId })
    } finally {
      setIsSyncing(false)
    }
  }

  return (
    <>
      <Header>
        <div className='flex items-center gap-3'>
          <div className='flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary'>
            <Zap className='h-4 w-4' />
          </div>
          <div>
            <div className='flex items-center gap-2'>
              <h2 className='text-sm font-semibold'>Kaggle Auto-Runner</h2>
              {isRunning && !isPaused && (
                <Badge className='bg-emerald-600 hover:bg-emerald-600 gap-1.5 text-[10px]'>
                  <span className='relative flex h-1.5 w-1.5'>
                    <span className='absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-75'></span>
                    <span className='relative inline-flex h-1.5 w-1.5 rounded-full bg-white'></span>
                  </span>
                  Đang hoạt động (Active)
                </Badge>
              )}
              {isRunning && isPaused && (
                <Badge variant='outline' className='border-amber-500 text-amber-500 text-[10px]'>
                  Tạm dừng (Paused)
                </Badge>
              )}
              {!isRunning && (
                <Badge variant='secondary' className='text-[10px]'>
                  Đã dừng (Idle)
                </Badge>
              )}
            </div>
            <p className='text-xs text-muted-foreground'>
              Hàng đợi thông minh tự động phân bổ GPU & tự động tải log đa tài khoản
            </p>
          </div>
        </div>

        <div className='flex items-center gap-2'>
          <Button
            variant='outline'
            size='sm'
            onClick={() => void sendTestNotification()}
            title='Bật hoặc kiểm tra thông báo Windows'
            className='text-xs gap-1.5'
          >
            <Bell className='h-3.5 w-3.5 text-primary' />
            <span>Thử thông báo Windows</span>
          </Button>

          {/* Nút Dừng tất cả các session đang chạy hoặc đợi GPU */}
          {(stats.running > 0 || stats.queued > 0) && (
            <Button
              variant='outline'
              size='sm'
              className='gap-1.5 border-destructive/60 text-destructive hover:bg-destructive/10'
              onClick={async () => {
                const totalActive = stats.running + stats.queued
                if (
                  confirm(
                    `Bạn có chắc chắn muốn dừng và hủy ${totalActive} session đang chạy/đợi GPU?`
                  )
                ) {
                  const tasksToStop = tasks.filter(
                    (t) =>
                      (t.status === 'running' || t.status === 'launching') &&
                      t.accountId &&
                      t.kernelRef
                  )
                  cancelAllActiveTasks()
                  if (tasksToStop.length > 0) {
                    const toastId = toast.loading(
                      `Đang dừng ${tasksToStop.length} phiên trên Kaggle và giải phóng GPU...`
                    )
                    for (const t of tasksToStop) {
                      try {
                        await kaggleApi.stopKaggleKernel(t.accountId!, t.kernelRef!)
                      } catch (e) {
                        console.error('Lỗi khi dừng kernel:', e)
                      }
                    }
                    toast.success(
                      `Đã dừng ${totalActive} session trên Kaggle và giải phóng GPU thành công!`,
                      { id: toastId }
                    )
                  } else {
                    toast.warning(
                      `Đã dừng ${totalActive} session trong Auto-Runner.`
                    )
                  }
                }
              }}
              title='Dừng tất cả các phiên đang chạy hoặc đang chờ GPU'
            >
              <Square className='h-3.5 w-3.5 fill-current' />
              <span>Dừng các session ({stats.running + stats.queued})</span>
            </Button>
          )}

          {!isRunning || isPaused ? (
            <Button
              size='sm'
              className='gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white'
              onClick={handleStart}
            >
              <Play className='h-3.5 w-3.5 fill-current' />
              <span>{isPaused ? 'Tiếp tục chạy' : 'Bắt đầu chạy'}</span>
            </Button>
          ) : (
            <Button
              variant='outline'
              size='sm'
              className='gap-1.5 border-amber-500 text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-950'
              onClick={pauseRunner}
            >
              <Pause className='h-3.5 w-3.5' />
              <span>Tạm dừng</span>
            </Button>
          )}

          {isRunning && (
            <Button
              variant='destructive'
              size='sm'
              className='gap-1.5'
              onClick={async () => {
                const tasksToStop = tasks.filter(
                  (t) =>
                    (t.status === 'running' || t.status === 'launching') &&
                    t.accountId &&
                    t.kernelRef
                )
                stopRunner({ cancelRunningTasks: true })
                if (tasksToStop.length > 0) {
                  const toastId = toast.loading('Đang dừng các phiên đang chạy trên Kaggle...')
                  for (const t of tasksToStop) {
                    try {
                      await kaggleApi.stopKaggleKernel(t.accountId!, t.kernelRef!)
                    } catch (e) {
                      console.error('Lỗi khi dừng kernel:', e)
                    }
                  }
                  toast.success(
                    'Đã dừng tiến trình Auto-Runner và giải phóng GPU trên Kaggle.',
                    { id: toastId }
                  )
                } else {
                  toast.info('Đã dừng tiến trình Auto-Runner.')
                }
              }}
            >
              <Square className='h-3.5 w-3.5' />
              <span>Dừng hẳn</span>
            </Button>
          )}
        </div>
      </Header>

      <Main className='space-y-4'>
        {/* Stats Row */}
        <div className='grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6'>
          <Card className='p-3 flex items-center justify-between'>
            <div>
              <p className='text-[11px] font-medium text-muted-foreground'>Tổng số lệnh</p>
              <h3 className='text-xl font-bold tracking-tight'>{stats.total}</h3>
            </div>
            <FileCode className='h-5 w-5 text-muted-foreground/60' />
          </Card>
          <Card className='p-3 flex items-center justify-between'>
            <div>
              <p className='text-[11px] font-medium text-muted-foreground'>Chờ nạp lệnh</p>
              <h3 className='text-xl font-bold tracking-tight text-blue-600 dark:text-blue-400'>
                {stats.pending}
              </h3>
            </div>
            <Clock className='h-5 w-5 text-blue-500/60' />
          </Card>
          <Card className='p-3 flex items-center justify-between'>
            <div>
              <p className='text-[11px] font-medium text-muted-foreground'>Đợi GPU (Queued)</p>
              <h3 className='text-xl font-bold tracking-tight text-amber-600 dark:text-amber-400'>
                {stats.queued}
              </h3>
            </div>
            <Clock className='h-5 w-5 text-amber-500/60' />
          </Card>
          <Card className='p-3 flex items-center justify-between'>
            <div>
              <p className='text-[11px] font-medium text-muted-foreground'>Đang train GPU</p>
              <h3 className='text-xl font-bold tracking-tight text-emerald-600 dark:text-emerald-400'>
                {stats.running}
              </h3>
            </div>
            <Loader2 className={`h-5 w-5 text-emerald-500/60 ${stats.running > 0 ? 'animate-spin' : ''}`} />
          </Card>
          <Card className='p-3 flex items-center justify-between'>
            <div>
              <p className='text-[11px] font-medium text-muted-foreground'>Hoàn tất & Lưu log</p>
              <h3 className='text-xl font-bold tracking-tight text-emerald-700 dark:text-emerald-300'>
                {stats.completed}
              </h3>
            </div>
            <CheckCircle2 className='h-5 w-5 text-emerald-600/60' />
          </Card>
          <Card className='p-3 flex items-center justify-between'>
            <div>
              <p className='text-[11px] font-medium text-muted-foreground'>Lỗi / Bị hủy</p>
              <h3 className='text-xl font-bold tracking-tight text-destructive'>
                {stats.failed}
              </h3>
            </div>
            <RotateCcw className='h-5 w-5 text-destructive/60' />
          </Card>
        </div>

        {/* Setup & Add Commands Section */}
        <Card>
          <CardHeader className='pb-3 pt-4 px-4 cursor-pointer select-none' onClick={() => setShowSetup(!showSetup)}>
            <div className='flex items-center justify-between'>
              <div className='flex items-center gap-2'>
                <CardTitle className='text-sm font-semibold flex items-center gap-2'>
                  <span>Cấu hình tự động & Nạp lệnh chạy</span>
                  {config.codeDir ? (
                    <Badge variant='outline' className='text-[10px] font-normal text-muted-foreground'>
                      Code: {config.codeDir.slice(-30)}
                    </Badge>
                  ) : (
                    <Badge variant='destructive' className='text-[10px] font-normal'>
                      Chưa chọn thư mục code
                    </Badge>
                  )}
                  {config.selectedAccounts.length > 0 ? (
                    <Badge variant='secondary' className='text-[10px] font-normal'>
                      {config.selectedAccounts.length} accounts đã chọn
                    </Badge>
                  ) : (
                    <Badge variant='destructive' className='text-[10px] font-normal'>
                      Chưa chọn account
                    </Badge>
                  )}
                </CardTitle>
              </div>
              <Button variant='ghost' size='sm' className='h-7 w-7 p-0'>
                {showSetup ? <ChevronUp className='h-4 w-4' /> : <ChevronDown className='h-4 w-4' />}
              </Button>
            </div>
            <CardDescription className='text-xs'>
              Thiết lập thư mục mã nguồn, thư mục tự động lưu log và chọn các tài khoản Kaggle có sẵn
            </CardDescription>
          </CardHeader>

          {showSetup && (
            <CardContent className='space-y-4 px-4 pb-4 pt-1 border-t'>
              <div className='grid grid-cols-1 md:grid-cols-2 gap-4 pt-3'>
                {/* 1. Working Code Dir */}
                <div className='space-y-1.5'>
                  <Label className='text-xs font-semibold flex items-center justify-between'>
                    <span>Thư mục chứa mã nguồn (Code Directory) *</span>
                  </Label>
                  <div className='flex items-center gap-2'>
                    <Input
                      placeholder='C:\Users\tam\Documents\GitHub\gcd-hosts\prototail'
                      value={config.codeDir}
                      onChange={(e) => setConfig({ codeDir: e.target.value })}
                      className='text-xs h-8 font-mono'
                    />
                    <Button
                      variant='outline'
                      size='sm'
                      className='h-8 shrink-0 gap-1.5 text-xs'
                      onClick={handlePickCodeDir}
                    >
                      <FolderOpen className='h-3.5 w-3.5' />
                      <span>Browse</span>
                    </Button>
                  </div>
                  <p className='text-[11px] text-muted-foreground'>
                    Các lệnh trong hàng đợi sẽ được gọi thực thi trực tiếp tại thư mục này.
                  </p>
                </div>

                {/* 2. Log Auto-download Dir */}
                <div className='space-y-1.5'>
                  <Label className='text-xs font-semibold flex items-center justify-between'>
                    <span>Thư mục tự động lưu file Log khi train xong *</span>
                  </Label>
                  <div className='flex items-center gap-2'>
                    <Input
                      placeholder='D:\Kaggle_Logs\prototail'
                      value={config.logsDir}
                      onChange={(e) => setConfig({ logsDir: e.target.value })}
                      className='text-xs h-8 font-mono'
                    />
                    <Button
                      variant='outline'
                      size='sm'
                      className='h-8 shrink-0 gap-1.5 text-xs'
                      onClick={handlePickLogsDir}
                    >
                      <FolderOpen className='h-3.5 w-3.5' />
                      <span>Browse</span>
                    </Button>
                  </div>
                  <p className='text-[11px] text-muted-foreground'>
                    Khi mỗi session Kaggle chạy xong, full log (.log/.txt) sẽ tự động tải về đây.
                  </p>
                </div>
              </div>

              {/* Safe Delay Setting */}
              <div className='flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/20 p-3'>
                <div className='space-y-0.5'>
                  <Label className='text-xs font-semibold flex items-center gap-1.5'>
                    <Clock className='h-3.5 w-3.5 text-primary' />
                    <span>Khoảng cách thời gian giữa các lệnh (Giãn cách an toàn)</span>
                  </Label>
                  <p className='text-[11px] text-muted-foreground'>
                    Thời gian nghỉ giữa các lần kích hoạt lệnh kế tiếp lên Kaggle để đảm bảo an toàn tài khoản và tránh tắc nghẽn.
                  </p>
                </div>
                <div className='flex items-center gap-2'>
                  <Input
                    type='number'
                    min={1}
                    max={120}
                    value={config.dispatchDelaySeconds ?? 8}
                    onChange={(e) =>
                      setConfig({
                        dispatchDelaySeconds: Math.max(1, parseInt(e.target.value) || 8),
                      })
                    }
                    className='h-8 w-20 text-xs font-mono text-center'
                  />
                  <span className='text-xs text-muted-foreground font-medium'>giây</span>
                </div>
              </div>

              {/* Polling Interval Setting */}
              <div className='flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/20 p-3'>
                <div className='space-y-0.5'>
                  <Label className='text-xs font-semibold flex items-center gap-1.5'>
                    <RefreshCw className='h-3.5 w-3.5 text-primary' />
                    <span>Chu kỳ kiểm tra tiến trình (Polling Interval)</span>
                  </Label>
                  <p className='text-[11px] text-muted-foreground'>
                    Khoảng cách giữa các lần kiểm tra kernel (khuyên dùng 3 - 5 phút để tuyệt đối không bị Kaggle giới hạn API 429).
                  </p>
                </div>
                <div className='flex flex-wrap items-center gap-2'>
                  <div className='flex items-center gap-1'>
                    {[
                      { label: '1 phút', sec: 60 },
                      { label: '3 phút', sec: 180 },
                      { label: '5 phút (chuẩn)', sec: 300 },
                      { label: '10 phút', sec: 600 },
                    ].map((p) => {
                      const currentSec = Math.round((config.pollIntervalMs || 300000) / 1000)
                      const isSelected = currentSec === p.sec
                      return (
                        <Button
                          key={p.sec}
                          type='button'
                          size='sm'
                          variant={isSelected ? 'default' : 'outline'}
                          className='h-7 px-2.5 text-xs'
                          onClick={() => setConfig({ pollIntervalMs: p.sec * 1000 })}
                        >
                          {p.label}
                        </Button>
                      )
                    })}
                  </div>
                  <div className='flex items-center gap-1.5 ml-1'>
                    <Input
                      type='number'
                      min={10}
                      max={3600}
                      value={Math.round((config.pollIntervalMs || 300000) / 1000)}
                      onChange={(e) =>
                        setConfig({
                          pollIntervalMs: Math.max(10, parseInt(e.target.value) || 300) * 1000,
                        })
                      }
                      className='h-7 w-18 text-xs font-mono text-center'
                    />
                    <span className='text-xs text-muted-foreground font-medium'>giây</span>
                  </div>
                </div>
              </div>

              {/* 3. Account Pool & GPU Slots */}
              <div className='rounded-lg border bg-muted/20 p-3 space-y-2.5'>
                <div className='flex flex-wrap items-center justify-between gap-2'>
                  <div className='flex items-center gap-2'>
                    <Label className='text-xs font-semibold'>Chọn tài khoản Kaggle tham gia chạy:</Label>
                    <span className='text-[11px] text-muted-foreground'>
                      (Hệ thống tự động điều phối: acc nào trống GPU slot sẽ chạy trước)
                    </span>
                  </div>
                  <div className='flex items-center gap-2'>
                    <Button
                      variant='outline'
                      size='sm'
                      disabled={isRefreshingQuotas || managedAccounts.length === 0}
                      className='h-6 text-[11px] px-2 gap-1'
                      onClick={handleRefreshAllQuotas}
                      title='Lấy số giờ GPU còn lại & thời gian reset tuần từ Kaggle'
                    >
                      <RefreshCw className={cn('h-3 w-3', isRefreshingQuotas && 'animate-spin')} />
                      <span>{isRefreshingQuotas ? 'Đang lấy Quota...' : 'Cập nhật Quota'}</span>
                    </Button>
                    <Button variant='ghost' size='sm' className='h-6 text-[11px] px-2' onClick={handleSelectAllAccounts}>
                      Chọn tất cả
                    </Button>
                    <Button variant='ghost' size='sm' className='h-6 text-[11px] px-2' onClick={handleDeselectAllAccounts}>
                      Bỏ chọn hết
                    </Button>
                  </div>
                </div>

                {/* Quota & 12h Session Allocation Summary */}
                <div className='flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background/80 px-3 py-2 text-xs'>
                  {allocationSummary.accountsWithQuota === 0 ? (
                    <div className='flex items-center gap-2 text-muted-foreground text-[11px]'>
                      <Clock className='h-3.5 w-3.5 text-primary shrink-0' />
                      <span>
                        Chưa có dữ liệu GPU Quota cho các tài khoản đã chọn. Bấm <strong>&quot;Cập nhật Quota&quot;</strong> để tính tổng số phiên 12h (<code>giờ ÷ 12</code>) và đếm ngược thời gian reset.
                      </span>
                    </div>
                  ) : (
                    <>
                      <div className='flex flex-wrap items-center gap-3'>
                        <div className='flex items-center gap-1.5'>
                          <Clock className='h-3.5 w-3.5 text-primary' />
                          <span className='text-muted-foreground'>Tổng GPU còn lại:</span>
                          <span className='font-semibold font-mono'>
                            {allocationSummary.totalRemainingHours.toFixed(1)}h
                          </span>
                        </div>
                        <span className='text-muted-foreground/40'>•</span>
                        <div className='flex items-center gap-1.5'>
                          <span className='text-muted-foreground'>Phân bổ được (÷ 12h):</span>
                          <Badge
                            variant={allocationSummary.totalFullSessions > 0 ? 'default' : 'destructive'}
                            className='text-[11px] font-mono px-1.5 py-0 h-5 bg-emerald-600 hover:bg-emerald-600'
                          >
                            {allocationSummary.totalFullSessions} phiên 12h
                          </Badge>
                          {allocationSummary.remainderHours >= 0.5 && (
                            <span className='text-[11px] text-muted-foreground font-mono'>
                              (+{allocationSummary.remainderHours.toFixed(1)}h lẻ)
                            </span>
                          )}
                        </div>
                        {stats.pending > 0 && (
                          <>
                            <span className='text-muted-foreground/40'>•</span>
                            <span
                              className={cn(
                                'text-[11px] font-medium',
                                allocationSummary.totalFullSessions >= stats.pending
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-amber-600 dark:text-amber-400'
                              )}
                            >
                              {allocationSummary.totalFullSessions >= stats.pending
                                ? `Đủ chạy hết ${stats.pending} lệnh đang chờ`
                                : `Đang chờ ${stats.pending} lệnh (thiếu ${stats.pending - allocationSummary.totalFullSessions} phiên 12h)`}
                            </span>
                          </>
                        )}
                      </div>
                      {allocationSummary.earliestResetMs !== null && (
                        <div className='text-[11px] text-muted-foreground font-mono'>
                          Reset gần nhất: còn {formatDurationCompact(allocationSummary.earliestResetMs - nowMs)}
                        </div>
                      )}
                    </>
                  )}
                </div>

                {/* Accounts Checkbox Grid */}
                {managedAccounts.length === 0 ? (
                  <p className='text-xs text-muted-foreground py-2'>
                    Chưa có tài khoản Kaggle nào được quản lý. Vui lòng thêm tài khoản ở trang Kaggle Accounts.
                  </p>
                ) : (
                  <div className='grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5'>
                    {managedAccounts.map((acc) => {
                      const isChecked = config.selectedAccounts.includes(acc.id)
                      const remoteInfo = remoteInfoMap.get(acc.id)
                      const remoteOccupied = (remoteInfo?.running_count ?? 0) + (remoteInfo?.queued_count ?? 0)
                      const activeInQueue = tasks.filter(
                        (t) => t.accountId === acc.id && (t.status === 'running' || t.status === 'launching')
                      ).length
                      const totalOccupied = Math.max(remoteOccupied, activeInQueue)
                      const maxSessions = config.maxSessionsPerAccount || 2
                      const gpuQuota = quotaMap.get(acc.id)
                      const remHours = gpuQuota ? Math.max(0, gpuQuota.remaining_hours) : null
                      const fullSessions = remHours !== null ? Math.floor(remHours / 12) : null
                      const effectiveMaxSessions =
                        fullSessions !== null ? Math.min(maxSessions, fullSessions) : maxSessions
                      const isFull = totalOccupied >= effectiveMaxSessions
                      const remLeftover = remHours !== null ? remHours % 12 : null
                      const resetMs = gpuQuota?.refresh_at
                        ? new Date(gpuQuota.refresh_at).getTime() - nowMs
                        : null

                      return (
                        <div
                          key={acc.id}
                          className={`flex items-start gap-2.5 rounded-md border p-2.5 text-xs transition-colors ${
                            isChecked
                              ? 'border-primary/50 bg-primary/5'
                              : 'border-border/60 bg-background'
                          }`}
                        >
                          <Checkbox
                            id={`acc_${acc.id}`}
                            checked={isChecked}
                            onCheckedChange={(c) => handleToggleAccount(acc.id, Boolean(c))}
                            className='mt-0.5'
                          />
                          <div className='flex-1 min-w-0'>
                            <Label
                              htmlFor={`acc_${acc.id}`}
                              className='font-medium cursor-pointer block truncate'
                              title={acc.label || acc.username}
                            >
                              {acc.label || acc.username}
                            </Label>
                            <div className='flex items-center gap-1.5 mt-1'>
                              <span className='text-[10px] text-muted-foreground truncate'>
                                @{acc.username}
                              </span>
                              <Badge
                                variant={isFull ? 'destructive' : totalOccupied > 0 ? 'secondary' : 'outline'}
                                className='text-[9px] px-1 py-0 h-3.5 shrink-0'
                                title={
                                  fullSessions !== null && fullSessions < maxSessions
                                    ? `Giới hạn theo GPU quota còn lại (${fullSessions} phiên 12h)`
                                    : undefined
                                }
                              >
                                {totalOccupied}/{effectiveMaxSessions} Sessions
                              </Badge>
                            </div>
                            {gpuQuota && remHours !== null && fullSessions !== null && (
                              <div className='mt-1.5 pt-1 border-t border-border/50 space-y-0.5 text-[10px]'>
                                <div className='flex items-center justify-between gap-1'>
                                  <span className='font-mono text-muted-foreground'>
                                    {remHours.toFixed(1)}h/{gpuQuota.total_hours > 0 ? `${gpuQuota.total_hours.toFixed(0)}h` : '30h'}
                                  </span>
                                  <span
                                    className={cn(
                                      'font-semibold font-mono',
                                      fullSessions >= 2
                                        ? 'text-emerald-600 dark:text-emerald-400'
                                        : fullSessions === 1
                                          ? 'text-amber-600 dark:text-amber-400'
                                          : 'text-red-600 dark:text-red-400'
                                    )}
                                  >
                                    {fullSessions} phiên 12h
                                    {remLeftover !== null && remLeftover >= 0.5
                                      ? ` (+${remLeftover.toFixed(1)}h)`
                                      : ''}
                                  </span>
                                </div>
                                {resetMs !== null && !Number.isNaN(resetMs) && (
                                  <div className='text-[9px] text-muted-foreground font-mono truncate'>
                                    {resetMs > 0
                                      ? `Reset: còn ${formatDurationCompact(resetMs)}`
                                      : 'Quota sắp reset'}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                {/* Session Capacity Info */}
                <div className='flex items-center gap-1.5 pt-1 text-xs text-muted-foreground'>
                  <Info className='h-3.5 w-3.5 text-primary shrink-0' />
                  <span>
                    Mỗi tài khoản Kaggle có thể chạy tối đa 2 sessions đồng thời (theo giới hạn của Kaggle). Cấu hình phần cứng và GPU do code của bạn quyết định khi đẩy lên.
                  </span>
                </div>
              </div>

              {/* 4. Textarea for Adding Commands */}
              <div className='space-y-2 pt-1'>
                <div className='flex items-center justify-between'>
                  <Label className='text-xs font-semibold flex items-center gap-1.5'>
                    <ListPlus className='h-3.5 w-3.5 text-primary' />
                    <span>Dán danh sách các lệnh cần chạy (Mỗi dòng một lệnh):</span>
                  </Label>
                  <Button
                    variant='ghost'
                    size='sm'
                    className='h-6 text-xs text-muted-foreground hover:text-foreground'
                    onClick={handleImportFile}
                  >
                    <FolderOpen className='mr-1 h-3 w-3' />
                    Nhập từ file text (.txt)
                  </Button>
                </div>
                <Textarea
                  placeholder={`python kaggle_push.py --baseline simgcd --dataset-name cub --config Base --imb-ratio 20\npython kaggle_push.py --baseline simgcd --dataset-name cub --config Pseudo --imb-ratio 20\npython kaggle_push.py --baseline simgcd --dataset-name cub --config Prototype --imb-ratio 20\npython kaggle_push.py --baseline bacon --dataset-name cars --config Full --imb-ratio 50`}
                  value={commandsInput}
                  onChange={(e) => setCommandsInput(e.target.value)}
                  className='min-h-[100px] font-mono text-xs'
                />
                <div className='flex items-center justify-between'>
                  <span className='text-[11px] text-muted-foreground'>
                    Hỗ trợ các dòng comment bắt đầu bằng dấu # (hệ thống sẽ tự động bỏ qua).
                  </span>
                  <Button
                    size='sm'
                    className='h-8 text-xs gap-1.5'
                    onClick={handleAddCommands}
                  >
                    <ListPlus className='h-3.5 w-3.5' />
                    <span>Thêm vào hàng đợi</span>
                  </Button>
                </div>
              </div>
            </CardContent>
          )}
        </Card>

        {/* Queue Management & Table */}
        <Card className='flex flex-col'>
          <CardHeader className='pb-3 pt-4 px-4 border-b'>
            <div className='flex flex-wrap items-center justify-between gap-3'>
              <div className='flex items-center gap-3'>
                <CardTitle className='text-sm font-semibold'>Danh sách hàng đợi (Queue)</CardTitle>
                <Tabs value={filterTab} onValueChange={(v) => setFilterTab(v as any)}>
                  <TabsList className='h-7 text-xs'>
                    <TabsTrigger value='all' className='text-xs px-2.5 h-6'>
                      Tất cả ({stats.total})
                    </TabsTrigger>
                    <TabsTrigger value='pending' className='text-xs px-2.5 h-6'>
                      Chờ ({stats.pending})
                    </TabsTrigger>
                    <TabsTrigger value='queued' className='text-xs px-2.5 h-6'>
                      Đợi GPU ({stats.queued})
                    </TabsTrigger>
                    <TabsTrigger value='running' className='text-xs px-2.5 h-6'>
                      Đang train ({stats.running})
                    </TabsTrigger>
                    <TabsTrigger value='completed' className='text-xs px-2.5 h-6'>
                      Xong ({stats.completed})
                    </TabsTrigger>
                    <TabsTrigger value='failed' className='text-xs px-2.5 h-6'>
                      Lỗi ({stats.failed})
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>

              {/* Queue Action Buttons */}
              <div className='flex items-center gap-2'>
                {tasks.length > 0 && (
                  <>
                    <Button
                      variant='outline'
                      size='sm'
                      disabled={isSyncing}
                      className='h-7 text-xs text-blue-600 dark:text-blue-400 hover:bg-blue-500/10 gap-1'
                      onClick={handleSyncStatus}
                      title='Kiểm tra và cập nhật lại trạng thái các lệnh từ Kaggle ngay lập tức'
                    >
                      <RefreshCw className={cn('h-3 w-3', isSyncing && 'animate-spin')} />
                      <span>Đồng bộ từ Kaggle</span>
                    </Button>

                    <Button
                      variant='outline'
                      size='sm'
                      className='h-7 text-xs text-primary hover:bg-primary/10 gap-1'
                      onClick={() => {
                        if (
                          confirm(
                            'Bạn có chắc chắn muốn đặt lại toàn bộ các lệnh về trạng thái Chờ (Pending) để thống nhất chạy lại từ đầu?'
                          )
                        ) {
                          resetAllToPending('all')
                          toast.success('Đã đặt lại toàn bộ lệnh về trạng thái Chờ (Pending)!')
                        }
                      }}
                      title='Đưa tất cả các lệnh về trạng thái Chờ để thống nhất chạy lại từ đầu'
                    >
                      <RotateCcw className='h-3 w-3' />
                      <span>Đặt lại tất cả về Chờ</span>
                    </Button>
                  </>
                )}
                {stats.completed > 0 && (
                  <Button
                    variant='outline'
                    size='sm'
                    className='h-7 text-xs text-muted-foreground hover:text-foreground'
                    onClick={() => clearTasks('completed')}
                    title='Xóa các lệnh đã hoàn thành khỏi danh sách'
                  >
                    Dọn lệnh đã xong
                  </Button>
                )}
                {stats.failed > 0 && (
                  <Button
                    variant='outline'
                    size='sm'
                    className='h-7 text-xs text-muted-foreground hover:text-foreground'
                    onClick={() => clearTasks('failed')}
                    title='Xóa các lệnh bị lỗi khỏi danh sách'
                  >
                    Dọn lệnh lỗi
                  </Button>
                )}
                {tasks.length > 0 && (
                  <Button
                    variant='ghost'
                    size='sm'
                    className='h-7 text-xs text-destructive hover:bg-destructive/10'
                    onClick={() => {
                      if (confirm('Bạn có chắc chắn muốn xóa toàn bộ danh sách lệnh trong hàng đợi?')) {
                        clearTasks('all')
                      }
                    }}
                  >
                    <Trash2 className='h-3.5 w-3.5 mr-1' />
                    Xóa hết
                  </Button>
                )}
              </div>
            </div>
          </CardHeader>

          <CardContent className='p-0 overflow-x-auto'>
            {filteredTasks.length === 0 ? (
              <div className='py-12 text-center space-y-2'>
                <HelpCircle className='h-8 w-8 mx-auto text-muted-foreground/40' />
                <h4 className='text-sm font-semibold'>Chưa có lệnh nào trong danh mục này</h4>
                <p className='text-xs text-muted-foreground max-w-sm mx-auto'>
                  Dán các dòng lệnh cần chạy vào ô phía trên rồi bấm &quot;Thêm vào hàng đợi&quot; để bắt đầu.
                </p>
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow className='text-xs'>
                    <TableHead className='w-12 text-center'>#</TableHead>
                    <TableHead className='min-w-[280px]'>Lệnh thực thi (Command)</TableHead>
                    <TableHead className='w-32'>Tài khoản gán</TableHead>
                    <TableHead className='w-48'>Kernel ID trên Kaggle</TableHead>
                    <TableHead className='w-32'>Trạng thái</TableHead>
                    <TableHead className='w-40'>File Log đã lưu</TableHead>
                    <TableHead className='w-24 text-right'>Thao tác</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredTasks.map((task, idx) => {
                    const isPending = task.status === 'pending'
                    const isRunningTask = task.status === 'running' || task.status === 'launching'
                    const isFailed = task.status === 'failed' || task.status === 'cancelled'

                    return (
                      <TableRow key={task.id} className='text-xs'>
                        <TableCell className='text-center text-muted-foreground font-mono text-[11px]'>
                          {idx + 1}
                        </TableCell>
                        <TableCell>
                          <div className='space-y-1 max-w-lg'>
                            <div className='flex items-center gap-1.5'>
                              <code className='bg-muted/50 px-1.5 py-0.5 rounded font-mono text-[11px] truncate block' title={task.command}>
                                {task.command}
                              </code>
                              <Button
                                variant='ghost'
                                size='icon'
                                className='h-5 w-5 shrink-0'
                                onClick={() => {
                                  navigator.clipboard.writeText(task.command)
                                  toast.success('Đã sao chép lệnh')
                                }}
                                title='Sao chép lệnh'
                              >
                                <Copy className='h-3 w-3 text-muted-foreground' />
                              </Button>
                            </div>
                            {task.error && (
                              <p className='text-[10px] text-destructive truncate' title={task.error}>
                                ⚠️ Lỗi: {task.error}
                              </p>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          {task.accountId ? (
                            <Badge variant='outline' className='text-[11px] font-medium'>
                              {task.accountId}
                            </Badge>
                          ) : (
                            <span className='text-muted-foreground text-[11px] italic'>Tự động gán</span>
                          )}
                        </TableCell>
                        <TableCell>
                          {task.kernelRef ? (
                            <a
                              href={`https://www.kaggle.com/code/${task.kernelRef}`}
                              target='_blank'
                              rel='noreferrer'
                              className='flex items-center gap-1 text-primary hover:underline font-mono text-[11px]'
                            >
                              <span className='truncate'>{task.kernelRef}</span>
                              <ExternalLink className='h-3 w-3 shrink-0' />
                            </a>
                          ) : (
                            <span className='text-muted-foreground text-[11px]'>—</span>
                          )}
                        </TableCell>
                        <TableCell>
                          {task.status === 'pending' && (
                            <Badge variant='secondary' className='text-[10px] gap-1 font-normal'>
                              <Clock className='h-2.5 w-2.5' />
                              Đang chờ
                            </Badge>
                          )}
                          {task.status === 'launching' && (
                            <Badge variant='outline' className='text-[10px] gap-1 text-amber-500 border-amber-500/50'>
                              <Loader2 className='h-2.5 w-2.5 animate-spin' />
                              Đang push...
                            </Badge>
                          )}
                          {task.status === 'running' && (() => {
                            const isWaitingGpu =
                              task.liveStatus === 'queued' ||
                              task.liveStatus === 'starting' ||
                              task.liveStatus === 'preparing'
                            const timerInfo = !isWaitingGpu
                              ? getSessionTimeInfo(task.runningStartedAt ?? task.startedAt, nowMs)
                              : null
                            return (
                              <div className='space-y-1'>
                                {task.liveStatus === 'queued' ? (
                                  <Badge
                                    variant='outline'
                                    className='text-[10px] gap-1 text-amber-500 border-amber-500/50 bg-amber-50/40 dark:bg-amber-950/20'
                                  >
                                    <Clock className='h-2.5 w-2.5 animate-pulse' />
                                    Đang đợi GPU (Queued)
                                  </Badge>
                                ) : task.liveStatus === 'starting' || task.liveStatus === 'preparing' ? (
                                  <Badge
                                    variant='outline'
                                    className='text-[10px] gap-1 text-blue-500 border-blue-500/50 bg-blue-50/40 dark:bg-blue-950/20'
                                  >
                                    <Loader2 className='h-2.5 w-2.5 animate-spin' />
                                    Đang chuẩn bị...
                                  </Badge>
                                ) : (
                                  <Badge className='text-[10px] gap-1 bg-emerald-600 hover:bg-emerald-600'>
                                    <span className='relative flex h-1.5 w-1.5'>
                                      <span className='absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-75'></span>
                                      <span className='relative inline-flex h-1.5 w-1.5 rounded-full bg-white'></span>
                                    </span>
                                    Đang train GPU
                                  </Badge>
                                )}
                                {isWaitingGpu ? (
                                  <div className='text-[10px] font-mono text-muted-foreground flex items-center gap-1'>
                                    <Clock className='h-2.5 w-2.5 shrink-0' />
                                    <span>Chưa tính giờ (đang đợi)</span>
                                  </div>
                                ) : (
                                  timerInfo && (
                                    <div
                                      className={cn(
                                        'text-[10px] font-mono flex items-center gap-1',
                                        timerInfo.isOverLimit
                                          ? 'text-destructive font-semibold'
                                          : timerInfo.isNearLimit
                                            ? 'text-amber-600 dark:text-amber-400 font-semibold'
                                            : 'text-muted-foreground'
                                      )}
                                      title={`Đã chạy: ${timerInfo.elapsedText} / Giới hạn phiên Kaggle 12:00:00`}
                                    >
                                      <Clock className='h-2.5 w-2.5 shrink-0' />
                                      <span>
                                        {timerInfo.isOverLimit
                                          ? 'Đã chạm mốc 12h'
                                          : `Còn ${timerInfo.remainingText} / 12h`}
                                      </span>
                                    </div>
                                  )
                                )}
                              </div>
                            )
                          })()}
                          {task.status === 'completed' && (
                            <Badge variant='default' className='text-[10px] gap-1 bg-emerald-700 hover:bg-emerald-700'>
                              <CheckCircle2 className='h-2.5 w-2.5' />
                              Hoàn thành
                            </Badge>
                          )}
                          {task.status === 'failed' && (
                            <Badge variant='destructive' className='text-[10px]'>
                              Thất bại
                            </Badge>
                          )}
                          {task.status === 'cancelled' && (
                            <Badge variant='outline' className='text-[10px] text-muted-foreground'>
                              Đã hủy
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell>
                          {task.logPath ? (
                            <Button
                              variant='outline'
                              size='sm'
                              className='h-6 text-[10px] gap-1 px-2 font-mono'
                              onClick={() => handleOpenLogFile(task.logPath!)}
                              title={`Mở file log: ${task.logPath}`}
                            >
                              <FileText className='h-3 w-3 text-primary' />
                              <span>Mở file log</span>
                            </Button>
                          ) : task.kernelRef && (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') ? (
                            <Button
                              variant='outline'
                              size='sm'
                              disabled={downloadingTaskId === task.id}
                              className='h-6 text-[10px] gap-1 px-2 text-blue-600 dark:text-blue-400 hover:bg-blue-500/10'
                              onClick={() => handleDownloadTaskLog(task)}
                              title='Tải file log phiên chạy từ Kaggle về máy'
                            >
                              <Download className={cn('h-3 w-3', downloadingTaskId === task.id && 'animate-bounce')} />
                              <span>{downloadingTaskId === task.id ? 'Đang tải...' : 'Tải log về'}</span>
                            </Button>
                          ) : (
                            <span className='text-muted-foreground text-[11px]'>—</span>
                          )}
                        </TableCell>
                        <TableCell className='text-right'>
                          <div className='flex items-center justify-end gap-1'>
                            {isPending && (
                              <>
                                <Button
                                  variant='ghost'
                                  size='icon'
                                  className='h-6 w-6'
                                  onClick={() => moveTask(task.id, 'up')}
                                  title='Đẩy lên trên'
                                >
                                  <ArrowUp className='h-3 w-3' />
                                </Button>
                                <Button
                                  variant='ghost'
                                  size='icon'
                                  className='h-6 w-6'
                                  onClick={() => moveTask(task.id, 'down')}
                                  title='Đẩy xuống dưới'
                                >
                                  <ArrowDown className='h-3 w-3' />
                                </Button>
                              </>
                            )}

                            {isRunningTask && (
                              <Button
                                variant='ghost'
                                size='icon'
                                className='h-6 w-6 text-destructive hover:bg-destructive/10'
                                onClick={async () => {
                                  cancelTask(task.id)
                                  if (task.accountId && task.kernelRef) {
                                    const toastId = toast.loading(
                                      `Đang dừng phiên và giải phóng GPU trên Kaggle...`
                                    )
                                    try {
                                      await kaggleApi.stopKaggleKernel(
                                        task.accountId,
                                        task.kernelRef
                                      )
                                      toast.success(
                                        `Đã dừng và giải phóng GPU cho: ${task.command.slice(0, 30)}...`,
                                        { id: toastId }
                                      )
                                    } catch (e) {
                                      toast.error(`Lỗi dừng trên Kaggle: ${e}`, {
                                        id: toastId,
                                      })
                                    }
                                  } else {
                                    toast.warning(
                                      `Đã dừng tác vụ: ${task.command.slice(0, 40)}...`
                                    )
                                  }
                                }}
                                title='Dừng tác vụ này và giải phóng GPU'
                              >
                                <Square className='h-3 w-3 fill-current' />
                              </Button>
                            )}

                            {(task.status === 'completed' || isFailed) && task.kernelRef && (
                              <Button
                                variant='ghost'
                                size='icon'
                                className='h-6 w-6 text-emerald-600 hover:text-emerald-700 hover:bg-emerald-500/10'
                                onClick={() => {
                                  updateTask(task.id, {
                                    status: 'running',
                                    completedAt: undefined,
                                    liveStatus: 'running',
                                  })
                                  toast.info(`Đã chuyển tác vụ "${task.kernelRef}" về lại trạng thái "Đang train GPU"`)
                                }}
                                title='Chuyển trạng thái về Đang train GPU (nếu trên Kaggle vẫn đang chạy)'
                              >
                                <Play className='h-3 w-3 fill-current' />
                              </Button>
                            )}

                            {isFailed && (
                              <Button
                                variant='ghost'
                                size='icon'
                                className='h-6 w-6 text-primary'
                                onClick={() => retryTask(task.id)}
                                title='Đưa vào chờ để chạy lại (Retry)'
                              >
                                <RefreshCw className='h-3 w-3' />
                              </Button>
                            )}

                            <Button
                              variant='ghost'
                              size='icon'
                              className='h-6 w-6'
                              onClick={() => {
                                setSelectedTask(task)
                                setDetailsOpen(true)
                              }}
                              title='Xem chi tiết tác vụ'
                            >
                              <Info className='h-3 w-3' />
                            </Button>

                            {!isRunningTask && (
                              <Button
                                variant='ghost'
                                size='icon'
                                className='h-6 w-6 text-muted-foreground hover:text-destructive'
                                onClick={() => removeTask(task.id)}
                                title='Xóa tác vụ khỏi hàng đợi'
                              >
                                <Trash2 className='h-3 w-3' />
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </Main>

      <TaskDetailsDialog
        task={selectedTask}
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
      />
    </>
  )
}
