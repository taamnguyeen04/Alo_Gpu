// Notification service for AloGPU
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from '@tauri-apps/plugin-notification'

export interface NotificationOptions {
  title: string
  body: string
  icon?: 'info' | 'warning' | 'error' | 'success'
}

class NotificationService {
  private permissionGranted = false

  async isAllowed(): Promise<boolean> {
    try {
      this.permissionGranted = await isPermissionGranted()
      return this.permissionGranted
    } catch {
      return false
    }
  }

  async requestPermission(): Promise<boolean> {
    try {
      const permission = await requestPermission()
      this.permissionGranted = permission === 'granted'
      return this.permissionGranted
    } catch {
      return false
    }
  }

  async init() {
    try {
      this.permissionGranted = await isPermissionGranted()

      if (!this.permissionGranted) {
        const permission = await requestPermission()
        this.permissionGranted = permission === 'granted'
      }
    } catch (error) {
      if (import.meta.env.DEV) {
        // eslint-disable-next-line no-console
        console.error('Failed to initialize notifications:', error)
      }
    }
  }

  async notify(options: NotificationOptions) {
    if (!this.permissionGranted) {
      await this.init()
    }

    try {
      sendNotification({
        title: options.title,
        body: options.body,
      })
    } catch (error) {
      if (import.meta.env.DEV) {
        // eslint-disable-next-line no-console
        console.error('Failed to send notification:', error)
      }
    }
  }

  // Kaggle notification types
  async notifyKaggleKernelComplete(kernelName: string, title?: string) {
    const label = title || kernelName
    await this.notify({
      title: '✅ Kaggle Kernel Hoàn Thành',
      body: `Kernel "${label}" đã chạy xong thành công! File output đã sẵn sàng.`,
      icon: 'success',
    })
  }

  async notifyKaggleKernelError(
    kernelName: string,
    error?: string,
    title?: string
  ) {
    const label = title || kernelName
    await this.notify({
      title: '❌ Kaggle Kernel Thất Bại',
      body: error
        ? `Kernel "${label}" gặp lỗi: ${error}`
        : `Kernel "${label}" đã dừng do gặp lỗi khi chạy.`,
      icon: 'error',
    })
  }

  async notifyKaggleKernelCancelled(kernelName: string, title?: string) {
    const label = title || kernelName
    await this.notify({
      title: '⚠️ Kaggle Kernel Bị Hủy',
      body: `Kernel "${label}" đã bị hủy (Cancelled).`,
      icon: 'warning',
    })
  }

  // Specific notification types
  async notifyAppCrash(appName: string, error?: string) {
    await this.notify({
      title: `App Crashed: ${appName}`,
      body: error || 'An error occurred in your Modal app.',
      icon: 'error',
    })
  }

  async notifyUploadComplete(filename: string) {
    await this.notify({
      title: 'Upload Complete',
      body: `${filename} has been uploaded successfully.`,
      icon: 'success',
    })
  }

  async notifyDownloadComplete(filename: string) {
    await this.notify({
      title: 'Download Complete',
      body: `${filename} has been downloaded successfully.`,
      icon: 'success',
    })
  }

  async notifyVolumeCreated(volumeName: string) {
    await this.notify({
      title: 'Volume Created',
      body: `Volume "${volumeName}" has been created successfully.`,
      icon: 'success',
    })
  }

  async notifyVolumeDeleted(volumeName: string) {
    await this.notify({
      title: 'Volume Deleted',
      body: `Volume "${volumeName}" has been deleted.`,
      icon: 'info',
    })
  }

  async notifyProfileSwitched(profileName: string) {
    await this.notify({
      title: 'Profile Switched',
      body: `Now using profile: ${profileName}`,
      icon: 'info',
    })
  }
}

export const notificationService = new NotificationService()
