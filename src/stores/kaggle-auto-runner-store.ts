import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type {
  AutoRunnerConfig,
  AutoRunnerTask,
} from '@/lib/kaggle-types'

interface AutoRunnerState {
  config: AutoRunnerConfig
  tasks: AutoRunnerTask[]
  isRunning: boolean
  isPaused: boolean

  // Actions
  setConfig: (partial: Partial<AutoRunnerConfig>) => void
  addTasks: (commands: string[] | string) => void
  removeTask: (id: string) => void
  retryTask: (id: string) => void
  clearTasks: (filter?: 'all' | 'completed' | 'failed') => void
  updateTask: (id: string, updates: Partial<AutoRunnerTask>) => void
  cancelTask: (id: string) => void
  cancelAllActiveTasks: () => void
  resetAllToPending: (filter?: 'all' | 'running_and_failed' | 'not_completed') => void
  startRunner: () => void
  pauseRunner: () => void
  stopRunner: (options?: { cancelRunningTasks?: boolean }) => void
  moveTask: (id: string, direction: 'up' | 'down') => void
}

const DEFAULT_CONFIG: AutoRunnerConfig = {
  codeDir: '',
  logsDir: '',
  selectedAccounts: [],
  maxSessionsPerAccount: 2, // Kaggle limit: 2 concurrent sessions
  pollIntervalMs: 300000, // 5 minutes
  dispatchDelaySeconds: 8,
}

export const useKaggleAutoRunnerStore = create<AutoRunnerState>()(
  persist(
    (set) => ({
      config: DEFAULT_CONFIG,
      tasks: [],
      isRunning: false,
      isPaused: false,

      setConfig: (partial) =>
        set((state) => ({
          config: { ...state.config, ...partial },
        })),

      addTasks: (commandsInput) => {
        const rawLines = Array.isArray(commandsInput)
          ? commandsInput
          : commandsInput.split('\n')

        const validCommands = rawLines
          .map((c) => c.trim())
          .filter((c) => c.length > 0 && !c.startsWith('#'))

        if (validCommands.length === 0) return

        const now = new Date().toISOString()
        const newTasks: AutoRunnerTask[] = validCommands.map((cmd, idx) => ({
          id: `task_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`,
          command: cmd,
          status: 'pending',
          createdAt: now,
        }))

        set((state) => ({
          tasks: [...state.tasks, ...newTasks],
        }))
      },

      removeTask: (id) =>
        set((state) => ({
          tasks: state.tasks.filter((t) => t.id !== id),
        })),

      retryTask: (id) =>
        set((state) => ({
          tasks: state.tasks.map((t) =>
            t.id === id
              ? {
                  ...t,
                  status: 'pending',
                  liveStatus: undefined,
                  accountId: undefined,
                  kernelRef: undefined,
                  error: undefined,
                  startedAt: undefined,
                  runningStartedAt: undefined,
                  completedAt: undefined,
                  logPath: undefined,
                  logLines: undefined,
                  logBytes: undefined,
                  output: undefined,
                }
              : t
          ),
        })),

      clearTasks: (filter = 'completed') =>
        set((state) => {
          if (filter === 'all') return { tasks: [] }
          if (filter === 'completed') {
            return {
              tasks: state.tasks.filter((t) => t.status !== 'completed'),
            }
          }
          if (filter === 'failed') {
            return {
              tasks: state.tasks.filter(
                (t) => t.status !== 'failed' && t.status !== 'cancelled'
              ),
            }
          }
          return { tasks: state.tasks }
        }),

      updateTask: (id, updates) =>
        set((state) => ({
          tasks: state.tasks.map((t) =>
            t.id === id ? { ...t, ...updates } : t
          ),
        })),

      cancelTask: (id) =>
        set((state) => ({
          tasks: state.tasks.map((t) =>
            t.id === id
              ? {
                  ...t,
                  status: 'cancelled',
                  completedAt: new Date().toISOString(),
                  error: 'Đã dừng theo yêu cầu của người dùng',
                }
              : t
          ),
        })),

      cancelAllActiveTasks: () =>
        set((state) => ({
          tasks: state.tasks.map((t) =>
            t.status === 'running' || t.status === 'launching'
              ? {
                  ...t,
                  status: 'cancelled',
                  completedAt: new Date().toISOString(),
                  error: 'Đã dừng theo yêu cầu của người dùng',
                }
              : t
          ),
        })),

      resetAllToPending: (filter = 'all') =>
        set((state) => ({
          isRunning: false,
          isPaused: false,
          tasks: state.tasks.map((t) => {
            const shouldReset =
              filter === 'all' ||
              (filter === 'running_and_failed' &&
                (t.status === 'running' ||
                  t.status === 'launching' ||
                  t.status === 'failed' ||
                  t.status === 'cancelled')) ||
              (filter === 'not_completed' && t.status !== 'completed')

            if (shouldReset) {
              return {
                ...t,
                status: 'pending',
                liveStatus: undefined,
                accountId: undefined,
                kernelRef: undefined,
                error: undefined,
                startedAt: undefined,
                completedAt: undefined,
                logPath: undefined,
                logLines: undefined,
                logBytes: undefined,
                output: undefined,
              }
            }
            return t
          }),
        })),

      startRunner: () =>
        set({
          isRunning: true,
          isPaused: false,
        }),

      pauseRunner: () =>
        set({
          isPaused: true,
        }),

      stopRunner: (options = { cancelRunningTasks: true }) =>
        set((state) => ({
          isRunning: false,
          isPaused: false,
          tasks: options?.cancelRunningTasks
            ? state.tasks.map((t) =>
                t.status === 'running' || t.status === 'launching'
                  ? {
                      ...t,
                      status: 'cancelled',
                      completedAt: new Date().toISOString(),
                      error: 'Đã dừng theo yêu cầu của người dùng',
                    }
                  : t
              )
            : state.tasks,
        })),

      moveTask: (id, direction) =>
        set((state) => {
          const index = state.tasks.findIndex((t) => t.id === id)
          if (index === -1) return state
          if (direction === 'up' && index === 0) return state
          if (direction === 'down' && index === state.tasks.length - 1)
            return state

          const targetIndex = direction === 'up' ? index - 1 : index + 1
          const updated = [...state.tasks]
          const [moved] = updated.splice(index, 1)
          updated.splice(targetIndex, 0, moved)

          return { tasks: updated }
        }),
    }),
    {
      name: 'kaggle-auto-runner-storage',
      partialize: (state) => ({
        config: state.config,
        tasks: state.tasks,
        isRunning: state.isRunning,
        isPaused: state.isPaused,
      }),
    }
  )
)
