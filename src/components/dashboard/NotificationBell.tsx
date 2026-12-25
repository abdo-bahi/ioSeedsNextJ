"use client"

import { useState } from "react"
import { Bell, Check, CheckCheck, History } from "lucide-react"
import { trpc } from "@/lib/trpc/client"
import { useSSE } from "@/lib/use-sse"
import { NotificationHistoryDialog } from "@/components/dashboard/NotificationHistoryDialog"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Button } from "@/components/ui/button"
import { t, formatRelative } from "@/i18n"

type NotificationRow = {
  id: string
  type: string
  title: string
  message: string
  isRead: boolean
  createdAt: Date | string
}

export function NotificationBell() {
  const utils = trpc.useUtils()
  const [open, setOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)

  const { data: notifications } = trpc.notification.getUnread.useQuery()

  const markRead = trpc.notification.markRead.useMutation({
    onSuccess: () => utils.notification.getUnread.invalidate(),
  })
  const markAllRead = trpc.notification.markAllRead.useMutation({
    onSuccess: () => utils.notification.getUnread.invalidate(),
  })

  // Live push via SSE — getUnread is session-scoped server-side,
  // so any incoming notification event just triggers a refetch
  useSSE({
    notification: () => {
      utils.notification.getUnread.invalidate()
      utils.notification.getAll.invalidate()
    },
  })

  const count = notifications?.length ?? 0

  return (
    <>
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="relative h-[36px] w-[36px] text-muted-foreground hover:text-primary hover:bg-green-soft"
          />
        }
      >
        <Bell className="h-[16px] w-[16px]" />
        {count > 0 && (
          <span className="absolute top-1 right-1 h-[16px] w-[16px] rounded-full bg-[#D95F5F] text-white text-[9px] font-bold flex items-center justify-center">
            {count > 9 ? "9+" : count}
          </span>
        )}
      </PopoverTrigger>

      <PopoverContent align="end" className="w-[340px] p-0">

        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-border">
          <p className="text-[14px] font-semibold text-foreground">
            {t("notifications.bell.title")}
            {count > 0 && (
              <span className="ml-2 text-[11px] bg-[#D95F5F] text-white px-1.5 py-0.5 rounded-full">
                {count}
              </span>
            )}
          </p>
          {count > 0 && (
            <button
              onClick={() => markAllRead.mutate()}
              className="text-[11px] text-primary hover:text-[#2D8653] flex items-center gap-1"
            >
              <CheckCheck className="h-3 w-3" />
              {t("notifications.bell.markAll")}
            </button>
          )}
        </div>

        {/* List */}
        <div className="max-h-[320px] overflow-y-auto">
          {(notifications?.length === 0 || !notifications) && (
            <div className="px-4 py-8 text-center text-[13px] text-muted-foreground">
              {t("notifications.bell.empty")}
            </div>
          )}

          {notifications?.map((n: NotificationRow) => (
            <div
              key={n.id}
              className="flex gap-3 px-4 py-3 border-b border-[#F0F7F3] hover:bg-canvas cursor-pointer"
              onClick={() => markRead.mutate({ id: n.id })}
            >
              <div className={`h-2 w-2 rounded-full mt-1.5 flex-shrink-0 ${
                n.type === "MIN_THRESHOLD" || n.type === "MAX_THRESHOLD"
                  ? "bg-[#E89B2D]"
                  : n.type === "MCU_INACTIVE" || n.type === "DEVICE_INACTIVE"
                    ? "bg-[#D95F5F]"
                    : "bg-primary"
              }`} />
              <div className="flex-1 min-w-0">
                <p className="text-[13px] font-medium text-foreground">
                  {n.title}
                </p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  {n.message}
                </p>
                <p className="text-[10px] text-muted-foreground mt-1">
                  {formatRelative(n.createdAt)}
                </p>
              </div>
              <Check className="h-3.5 w-3.5 text-muted-foreground flex-shrink-0 mt-1" />
            </div>
          ))}
        </div>

        {/* Footer: full history (read + unread, including threshold alerts) */}
        <div className="border-t border-border p-2">
          <button
            onClick={() => {
              setOpen(false)
              setHistoryOpen(true)
            }}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-[12px] font-medium text-primary transition-colors hover:bg-green-soft"
          >
            <History className="h-3.5 w-3.5" />
            {t("notifications.bell.history")}
          </button>
        </div>

      </PopoverContent>
    </Popover>

    <NotificationHistoryDialog
      open={historyOpen}
      onOpenChange={setHistoryOpen}
    />
    </>
  )
}