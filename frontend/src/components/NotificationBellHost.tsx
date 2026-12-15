import NotificationBell from './NotificationBell'
import { useMatch } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'

/**
 * Колокольчик вне AppLayout: иначе при смене роута layout размонтируется
 * вместе с открытым Popover и виджет «залипает» / дёргается.
 */
export default function NotificationBellHost() {
  const { token } = useAuth()
  const paymentPage = useMatch('/payments/*')
  if (!token || paymentPage) return null
  return <NotificationBell />
}
