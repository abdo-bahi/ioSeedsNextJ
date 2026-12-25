"use client"

import { useState } from "react"
import { Check, CheckCheck, History, Mail } from "lucide-react"
import { trpc } from "@/lib/trpc/client"
import { useLocale } from "@/components/locale-provider"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { t, formatRelative, type I18nKey } from "@/i18n"

type HistoryFilter = "ALL" | "THRESHOLD" | "UNREAD"

const PAGE_SIZE = 30
const MAX_TAKE = 200

type NotificationRow = {
  id: string
  type: string
  title: string
  message: string
  isRead: boolean
  createdAt: Date | string
}

export function NotificationHistoryDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const utils = trpc.useUtils()
  const { locale } = useLocale()
  const [filter, setFilter] = useState<HistoryFilter>("ALL")
  const [limit, setLimit] = useState(PAGE_SIZE)

  const { data: notifications, isLoading } = trpc.notification.getAll.useQuery(
    { skip: 0, take: limit, filter },
    { enabled: open }
  )
  const { data: unread } = trpc.notification.getUnread.useQuery(undefined, {
    enabled: open,
  })

  const refresh = () => {
    utils.notification.getUnread.invalidate()
    utils.notification.getAll.invalidate()
  }

  const markRead = trpc.notification.markRead.useMutation({ onSuccess: refresh })
  const markUnread = trpc.notification.markUnread.useMutation({ onSuccess: refresh })
  const markAllRead = trpc.notification.markAllRead.useMutation({ onSuccess: refresh })

  const unreadCount = unread?.length ?? 0
  const hasMore = !!notifications && notifications.length >= limit && limit < MAX_TAKE
  const dateLocale = locale === "ar" ? "ar-DZ" : "fr-DZ"

  const filters: { value: HistoryFilter; labelKey: I18nKey }[] = [
    { value: "ALL", labelKey: "notifications.history.filters.all" },
    { value: "THRESHOLD", labelKey: "notifications.history.filters.threshold" },
    { value: "UNREAD", labelKey: "notifications.history.filters.unread" },
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[560px] max-h-[85vh] flex flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="px-5 py-4 border-b border-border">
          <div className="flex items-start justify-between gap-3 pr-8">
            <div>
              <DialogTitle className="flex items-center gap-2 text-[16px] font-semibold">
                <History className="h-4 w-4 text-primary" />
                {t("notifications.history.title")}
                {unreadCount > 0 && (
                  <span className="rounded-full bg-[#D95F5F] px-1.5 py-0.5 text-[10px] font-semibold text-white">
                    {unreadCount}
                  </span>
                )}
              </DialogTitle>
              <DialogDescription className="mt-1 text-[12px] text-muted-foreground">
                {t("notifications.history.subtitle")}
              </DialogDescription>
            </div>

            {unreadCount > 0 && (
              <button
                onClick={() => markAllRead.mutate()}
                disabled={markAllRead.isPending}
                className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-primary hover:text-[#2D8653] disabled:opacity-50"
              >
                <CheckCheck className="h-3.5 w-3.5" />
                {t("notifications.bell.markAll")}
              </button>
            )}
          </div>

          {/* Filter tabs */}
          <div className="mt-3 flex items-center gap-1.5">
            {filters.map((f) => (
              <button
                key={f.value}
                onClick={() => {
                  setFilter(f.value)
                  setLimit(PAGE_SIZE)
                }}
                className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                  filter === f.value
                    ? "bg-primary text-white"
                    : "bg-canvas text-muted-foreground hover:bg-green-soft hover:text-foreground"
                }`}
              >
                {t(f.labelKey)}
              </button>
            ))}
          </div>
        </DialogHeader>

        {/* History list */}
        <div className="flex-1 overflow-y-auto">
          {isLoading && (
            <div className="px-5 py-10 text-center text-[13px] text-muted-foreground">
              {t("notifications.history.loading")}
            </div>
          )}

          {!isLoading && (!notifications || notifications.length === 0) && (
            <div className="flex flex-col items-center justify-center gap-2 px-5 py-12 text-center">
              <History className="h-8 w-8 text-muted-foreground/50" />
              <p className="text-[13px] text-muted-foreground">
                {t("notifications.history.empty")}
              </p>
            </div>
          )}

          {!isLoading &&
            notifications?.map((n: NotificationRow) => {
              const isUnread = !n.isRead
              return (
                <div
                  key={n.id}
                  onClick={() => {
                    if (isUnread) markRead.mutate({ id: n.id })
                  }}
                  className={`flex gap-3 border-b border-[#F0F7F3] px-5 py-3.5 last:border-b-0 ${
                    isUnread ? "bg-[#F7FBF8] cursor-pointer" : "bg-card"
                  }`}
                >
                  <div
                    className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${
                      n.type === "MIN_THRESHOLD" || n.type === "MAX_THRESHOLD"
                        ? "bg-[#E89B2D]"
                        : n.type === "MCU_INACTIVE" || n.type === "DEVICE_INACTIVE"
                        ? "bg-[#D95F5F]"
                        : "bg-primary"
                    }`}
                  />

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-[13px] font-medium text-foreground">
                        {n.title}
                      </p>
                      {isUnread && (
                        <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-primary">
                          {t("notifications.history.unread")}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      {n.message}
                    </p>
                    <p
                      className="mt-1 text-[10px] text-muted-foreground"
                      title={new Date(n.createdAt).toLocaleString(dateLocale)}
                    >
                      {formatRelative(n.createdAt)} ·{" "}
                      {new Date(n.createdAt).toLocaleString(dateLocale, {
                        day: "2-digit",
                        month: "short",
                        year: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </p>
                  </div>

                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      if (isUnread) markRead.mutate({ id: n.id })
                      else markUnread.mutate({ id: n.id })
                    }}
                    disabled={markRead.isPending || markUnread.isPending}
                    title={
                      isUnread
                        ? t("notifications.history.markRead")
                        : t("notifications.history.markUnread")
                    }
                    aria-label={
                      isUnread
                        ? t("notifications.history.markRead")
                        : t("notifications.history.markUnread")
                    }
                    className="mt-0.5 h-7 w-7 shrink-0 flex items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-green-soft hover:text-primary disabled:opacity-50"
                  >
                    {isUnread ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <Mail className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              )
            })}
        </div>

        {hasMore && (
          <div className="border-t border-border p-3">
            <button
              onClick={() => setLimit((prev) => Math.min(prev + PAGE_SIZE, MAX_TAKE))}
              className="w-full rounded-lg border border-border bg-canvas px-3 py-2 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-green-soft hover:text-foreground"
            >
              {t("notifications.history.loadMore")}
            </button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
