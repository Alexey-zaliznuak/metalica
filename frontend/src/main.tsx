import React from 'react'
import ReactDOM from 'react-dom/client'
import { CssBaseline, ThemeProvider } from '@mui/material'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import theme from './theme'
import { AuthProvider } from './auth/AuthContext'
import ProtectedRoute from './components/ProtectedRoute'
import AppLayout from './components/AppLayout'
import LoginPage from './pages/LoginPage'
import PaymentPage from './pages/PaymentPage'
import OrdersPage from './pages/OrdersPage'
import OrderThreadPage from './pages/OrderThreadPage'
import MetricsPage from './pages/MetricsPage'
import DevMetricsPage from './pages/DevMetricsPage'
import RevisionAnalyticsPage from './pages/RevisionAnalyticsPage'
import SketchAnalyticsPage from './pages/SketchAnalyticsPage'
import UsersPage from './pages/UsersPage'
import WorkloadPage from './pages/WorkloadPage'
import AssignmentJournalPage from './pages/AssignmentJournalPage'
import ChatsPage from './pages/ChatsPage'
import ChatThreadPage from './pages/ChatThreadPage'
import OrderStatusesPage from './pages/OrderStatusesPage'
import OrderLookupPage from './pages/OrderLookupPage'
import SketchTemplatesPage from './pages/SketchTemplatesPage'
import McpPage from './pages/McpPage'
import NotificationsPage from './pages/NotificationsPage'
import NotificationBellHost from './components/NotificationBellHost'
import { NotificationsProvider } from './notifications/NotificationsContext'
import type { OrderCountry } from './api/types'
import { useSpainOrderActivity } from './hooks/useSpainOrderActivity'

function App() {
  const [orderCountry, setOrderCountry] = React.useState<OrderCountry>('ru')
  const spainActivity = useSpainOrderActivity(orderCountry)

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <BrowserRouter>
        <NotificationsProvider>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/payments" element={<PaymentPage />} />
            <Route path="/payments/:kind/:leadId/:amount" element={<PaymentPage />} />
            <Route
              path="/orders"
              element={
                <ProtectedRoute>
                  <AppLayout orderCountry={{ value: orderCountry, onChange: setOrderCountry, ...spainActivity }}>
                    <OrdersPage country={orderCountry} />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/orders/:id"
              element={
                <ProtectedRoute>
                  <AppLayout>
                    <OrderThreadPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/metrics"
              element={
                <ProtectedRoute requiredScopes={['METRICS_VIEW']}>
                  <AppLayout>
                    <MetricsPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/dev-metrics"
              element={<ProtectedRoute requiredScopes={['API_METRICS_VIEW']}><AppLayout><DevMetricsPage /></AppLayout></ProtectedRoute>}
            />
            <Route
              path="/metrics/revisions"
              element={
                <ProtectedRoute requiredScopes={['METRICS_VIEW']}>
                  <AppLayout>
                    <RevisionAnalyticsPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/metrics/sketches"
              element={
                <ProtectedRoute requiredScopes={['METRICS_VIEW']}>
                  <AppLayout>
                    <SketchAnalyticsPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/workload"
              element={
                <ProtectedRoute requiredScopes={['WORKLOAD_VIEW']}>
                  <AppLayout>
                    <WorkloadPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/workload/journal"
              element={
                <ProtectedRoute requiredScopes={['WORKLOAD_VIEW']}>
                  <AppLayout>
                    <AssignmentJournalPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/chats"
              element={
                <ProtectedRoute>
                  <AppLayout>
                    <ChatsPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/chats/:id"
              element={
                <ProtectedRoute>
                  <AppLayout>
                    <ChatThreadPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/notifications"
              element={
                <ProtectedRoute>
                  <AppLayout>
                    <NotificationsPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/users"
              element={
                <ProtectedRoute requireShiftManagement>
                  <AppLayout>
                    <UsersPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/dictionary/mcp"
              element={<ProtectedRoute requireAdmin><AppLayout><McpPage /></AppLayout></ProtectedRoute>}
            />
            <Route
              path="/dictionary/sketches"
              element={
                <ProtectedRoute requireAdmin>
                  <AppLayout>
                    <SketchTemplatesPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/dictionary/statuses"
              element={
                <ProtectedRoute requireAdmin>
                  <AppLayout>
                    <OrderStatusesPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route
              path="/dictionary"
              element={<Navigate to="/dictionary/statuses" replace />}
            />
            <Route
              path="/order-statuses"
              element={<Navigate to="/dictionary/statuses" replace />}
            />
            <Route
              path="/dictionary/orders"
              element={
                <ProtectedRoute requireAdmin>
                  <AppLayout>
                    <OrderLookupPage />
                  </AppLayout>
                </ProtectedRoute>
              }
            />
            <Route path="*" element={<Navigate to="/orders" replace />} />
          </Routes>
          <NotificationBellHost />
        </NotificationsProvider>
      </BrowserRouter>
    </ThemeProvider>
  )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AuthProvider>
      <App />
    </AuthProvider>
  </React.StrictMode>,
)
