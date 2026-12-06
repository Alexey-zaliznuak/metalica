import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  Badge,
  Box,
  Button,
  CircularProgress,
  Divider,
  Fade,
  IconButton,
  Link as MuiLink,
  Paper,
  Popover,
  Stack,
  Typography,
  useMediaQuery,
  useTheme,
} from '@mui/material'
import NotificationsIcon from '@mui/icons-material/Notifications'
import ForumOutlinedIcon from '@mui/icons-material/ForumOutlined'
import AssignmentOutlinedIcon from '@mui/icons-material/AssignmentOutlined'
import { Link as RouterLink, useLocation } from 'react-router-dom'
import client from '../api/client'
import { describeApiError, logApiError } from '../api/errors'
import type {
  AppNotification,
  ChatMessageNotificationPayload,
  NotificationsPage,
  OrderStatusNotificationPayload,
} from '../api/types'
import { BRAND } from '../theme'
import { formatDateTime } from '../utils'
import { useNotifications } from '../notifications/NotificationsContext'

function isChatPayload(
  n: AppNotification,
): n is AppNotification & { payload: ChatMessageNotificationPayload } {
  return n.type === 'CHAT_MESSAGE'
}

function isOrderPayload(
  n: AppNotification,
): n is AppNotification & { payload: OrderStatusNotificationPayload } {
  return n.type === 'ORDER_STATUS'
}

function NotificationRow({ item }: { item: AppNotification }) {
  // readAt с сервера на момент открытия списка: уже прочитанные — тусклые,
  // те что были непрочитанными до открытия — с акцентом (даже после mark-all-read).
  const wasReadBeforeOpen = Boolean(item.readAt)
  return (
    <Box
      sx={{
        px: 1.5,
        py: 1.25,
        opacity: wasReadBeforeOpen ? 0.62 : 1,
        bgcolor: wasReadBeforeOpen ? 'action.hover' : 'background.paper',
        borderLeft: 3,
        borderColor: wasReadBeforeOpen ? 'transparent' : 'primary.main',
      }}
    >
      <Stack direction="row" spacing={1.25} alignItems="flex-start">
        <Box sx={{ color: wasReadBeforeOpen ? 'text.disabled' : 'primary.main', mt: 0.25 }}>
          {item.type === 'CHAT_MESSAGE' ? (
            <ForumOutlinedIcon fontSize="small" />
          ) : (
            <AssignmentOutlinedIcon fontSize="small" />
          )}
        </Box>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          {isChatPayload(item) ? (
            <Typography variant="body2" sx={{ fontWeight: wasReadBeforeOpen ? 400 : 600 }}>
              Пришло новое сообщение(я) в чате{' '}
              <MuiLink
                component={RouterLink}
                to={`/chats/${item.payload.chatId}`}
                underline="hover"
                color="inherit"
                sx={{ fontWeight: 700 }}
              >
                {item.payload.chatName}
              </MuiLink>
            </Typography>
          ) : isOrderPayload(item) ? (
            <Typography variant="body2" sx={{ fontWeight: wasReadBeforeOpen ? 400 : 600 }}>
              {item.payload.statusName}:{' '}
              <MuiLink
                component={RouterLink}
                to={`/orders/${item.payload.orderId}`}
                underline="hover"
                color="primary"
                sx={{ fontWeight: 700 }}
              >
                новый заказ {item.payload.orderNumber}
              </MuiLink>
            </Typography>
          ) : null}
          <Typography variant="caption" color="text.secondary">
            {formatDateTime(item.createdAt)}
          </Typography>
        </Box>
      </Stack>
    </Box>
  )
}

export default function NotificationBell() {
  const { unreadCount, toasts, mobileBellSlot, dismissToast, markOneRead, markAllRead } = useNotifications()
  const location = useLocation()
  const theme = useTheme()
  const inHeader = useMediaQuery(theme.breakpoints.down('lg'))
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)
  const [items, setItems] = useState<AppNotification[]>([])
  const [nextCursor, setNextCursor] = useState<number | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const open = Boolean(anchorEl)

  const loadPage = useCallback(async (cursor?: number | null) => {
    const { data } = await client.get<NotificationsPage>('/notifications', {
      params: { limit: 20, ...(cursor ? { cursor } : {}) },
    })
    return data
  }, [])

  const closeBell = useCallback(() => {
    setAnchorEl(null)
  }, [])

  const openBell = async (event: MouseEvent<HTMLElement>) => {
    // Повторный клик по кнопке — закрыть (toggle).
    if (open) {
      closeBell()
      return
    }

    setAnchorEl(event.currentTarget)
    setError(null)
    setLoading(true)
    try {
      // Сначала грузим список с актуальным readAt, потом помечаем прочитанными —
      // иначе гонка с markAllRead делает все строки серыми.
      const data = await loadPage()
      setItems(data.items)
      setNextCursor(data.nextCursor)
      setHasMore(data.hasMore)
      void markAllRead()
    } catch (err) {
      logApiError('загрузка уведомлений', err)
      setError(describeApiError(err, 'Не удалось загрузить уведомления'))
    } finally {
      setLoading(false)
    }
  }

  const loadMore = useCallback(async () => {
    if (!hasMore || nextCursor == null || loadingMore) return
    setLoadingMore(true)
    try {
      const data = await loadPage(nextCursor)
      setItems((prev) => [...prev, ...data.items])
      setNextCursor(data.nextCursor)
      setHasMore(data.hasMore)
    } catch (err) {
      logApiError('подгрузка уведомлений', err)
    } finally {
      setLoadingMore(false)
    }
  }, [hasMore, loadPage, loadingMore, nextCursor])

  useEffect(() => {
    if (!open || !sentinelRef.current || !listRef.current) return
    const root = listRef.current
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadMore()
        }
      },
      { root, rootMargin: '40px' },
    )
    observer.observe(sentinelRef.current)
    return () => observer.disconnect()
  }, [loadMore, open, items.length])

  // При навигации и смене расположения кнопки закрываем список со старым якорем.
  useEffect(() => {
    setAnchorEl(null)
  }, [inHeader, location.pathname, mobileBellSlot])

  const handleToastRead = async (toastKey: string, notificationId: number) => {
    dismissToast(toastKey)
    try {
      await markOneRead(notificationId)
    } catch (err) {
      logApiError('прочитать уведомление', err)
    }
  }

  const bell = (
    <Badge
      badgeContent={unreadCount > 99 ? '99+' : unreadCount}
      color="error"
      overlap="circular"
      invisible={unreadCount <= 0}
      sx={inHeader ? undefined : {
        position: 'fixed', right: 24, bottom: 24, zIndex: theme.zIndex.snackbar,
      }}
    >
      <IconButton
        onClick={(event) => void openBell(event)}
        aria-label="Уведомления"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? 'notification-bell-dialog' : undefined}
        sx={{
          width: inHeader ? 40 : 56,
          height: inHeader ? 40 : 56,
          color: 'primary.contrastText',
          ...(inHeader ? {} : {
            bgcolor: BRAND.main,
            boxShadow: 4,
            '&:hover': { bgcolor: BRAND.deep },
          }),
        }}
      >
        <NotificationsIcon />
      </IconButton>
    </Badge>
  )

  return (
    <>
      {inHeader ? mobileBellSlot && createPortal(bell, mobileBellSlot) : bell}
      {toasts.length > 0 && (
        <Stack
          spacing={1}
          sx={{
            position: 'fixed',
            right: { xs: 16, sm: 24 },
            top: { xs: 64, sm: 72, lg: 'auto' },
            bottom: { lg: 88 },
            width: { xs: 280, sm: 320 },
            maxWidth: 'calc(100vw - 32px)',
            zIndex: { xs: theme.zIndex.appBar + 1, lg: theme.zIndex.snackbar },
          }}
        >
          {toasts.map((toast) => (
            <Fade key={toast.key} in>
              <Paper
                elevation={6}
                sx={{
                  p: 1.25,
                  borderRadius: 2,
                  border: '1px solid',
                  borderColor: 'divider',
                  bgcolor: 'background.paper',
                  pointerEvents: 'auto',
                }}
              >
                <Stack spacing={1}>
                  {isChatPayload(toast.notification) ? (
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>
                      Новое сообщение(я) в чате {toast.notification.payload.chatName}
                    </Typography>
                  ) : isOrderPayload(toast.notification) ? (
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>
                      {toast.notification.payload.statusName}: новый заказ{' '}
                      {toast.notification.payload.orderNumber}
                    </Typography>
                  ) : null}
                  <Stack direction="row" justifyContent="flex-end" spacing={1}>
                    <Button size="small" onClick={() => dismissToast(toast.key)}>
                      Скрыть
                    </Button>
                    <Button
                      size="small"
                      variant="contained"
                      onClick={() => void handleToastRead(toast.key, toast.notification.id)}
                    >
                      Прочитать
                    </Button>
                  </Stack>
                </Stack>
              </Paper>
            </Fade>
          ))}
        </Stack>
      )}

      <Popover
        open={open}
        anchorEl={anchorEl}
        onClose={closeBell}
        disableRestoreFocus
        // Иначе MUI убирает scrollbar у body и fixed-кнопка прыгает влево/вправо.
        disableScrollLock
        anchorOrigin={{ vertical: inHeader ? 'bottom' : 'top', horizontal: 'right' }}
        transformOrigin={{ vertical: inHeader ? 'top' : 'bottom', horizontal: 'right' }}
        slotProps={{
          paper: {
            id: 'notification-bell-dialog',
            role: 'dialog',
            'aria-label': 'Уведомления',
            sx: {
              width: { xs: 320, sm: 380 },
              maxHeight: 440,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              mb: 1,
            },
          },
        }}
      >
        <Box sx={{ px: 2, py: 1.5 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 800 }}>
            Уведомления
          </Typography>
          <Typography variant="caption" color="text.secondary">
            За последние 3 суток · время МСК
          </Typography>
        </Box>
        <Divider />
        <Box ref={listRef} sx={{ overflowY: 'auto', flex: 1 }}>
          {loading ? (
            <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
              <CircularProgress size={28} />
            </Box>
          ) : error ? (
            <Typography color="error" sx={{ p: 2 }} variant="body2">
              {error}
            </Typography>
          ) : items.length === 0 ? (
            <Typography color="text.secondary" sx={{ p: 2 }} variant="body2">
              Пока нет уведомлений
            </Typography>
          ) : (
            <>
              {items.map((item) => (
                <NotificationRow key={item.id} item={item} />
              ))}
              <Box ref={sentinelRef} sx={{ height: 1 }} />
              {loadingMore && (
                <Box sx={{ display: 'flex', justifyContent: 'center', py: 1.5 }}>
                  <CircularProgress size={20} />
                </Box>
              )}
            </>
          )}
        </Box>
      </Popover>
    </>
  )
}
