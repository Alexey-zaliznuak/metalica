import AssignmentTurnedInIcon from '@mui/icons-material/AssignmentTurnedIn'
import ExpandMoreIcon from '@mui/icons-material/ExpandMore'
import ForumIcon from '@mui/icons-material/Forum'
import GroupIcon from '@mui/icons-material/Group'
import LanguageIcon from '@mui/icons-material/Language'
import InsightsIcon from '@mui/icons-material/Insights'
import SpeedIcon from '@mui/icons-material/Speed'
import ListAltIcon from '@mui/icons-material/ListAlt'
import LogoutIcon from '@mui/icons-material/Logout'
import LowPriorityIcon from '@mui/icons-material/LowPriority'
import SendIcon from '@mui/icons-material/Send'
import MenuBookIcon from '@mui/icons-material/MenuBook'
import ExtensionIcon from '@mui/icons-material/Extension'
import MenuIcon from '@mui/icons-material/Menu'
import NotificationsActiveIcon from '@mui/icons-material/NotificationsActive'
import {
  AppBar,
  Avatar,
  Box,
  Button,
  Chip,
  Container,
  Divider,
  Drawer,
  IconButton,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Stack,
  Toolbar,
  Tooltip,
  Typography,
} from '@mui/material'
import { useState, type ReactNode } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import type { OrderCountry, UserScope } from '../api/types'
import { useAuth } from '../auth/AuthContext'
import { useNotifications } from '../notifications/NotificationsContext'
import { canManageArtistShifts, hasScope, roleLabel } from '../utils'

interface NavItem {
  to: string
  icon: ReactNode
  label: string
  adminOnly?: boolean
  // Пункт показывается, если у пользователя есть любой из скоупов (или он ADMIN).
  requiredScopes?: UserScope[]
  shiftManagement?: boolean
  // Раздел со вложенными страницами: на десктопе раскрывается меню.
  children?: { to: string; icon: ReactNode; label: string }[]
}

const NAV_ITEMS: NavItem[] = [
  { to: '/orders', icon: <ListAltIcon />, label: 'Заказы' },
  { to: '/chats', icon: <ForumIcon />, label: 'Чаты' },
  { to: '/notifications', icon: <NotificationsActiveIcon />, label: 'Уведомления' },
  {
    to: '/metrics',
    icon: <InsightsIcon />,
    label: 'Метрики',
    requiredScopes: ['METRICS_VIEW'],
  },
  { to: '/dev-metrics', icon: <SpeedIcon />, label: 'API-метрики', requiredScopes: ['API_METRICS_VIEW'] },
  {
    to: '/workload',
    icon: <AssignmentTurnedInIcon />,
    label: 'Нагрузка',
    requiredScopes: ['WORKLOAD_VIEW'],
  },
  {
    to: '/users',
    icon: <GroupIcon />,
    label: 'Пользователи',
    shiftManagement: true,
  },
  {
    to: '/dictionary',
    icon: <MenuBookIcon />,
    label: 'Справочник',
    adminOnly: true,
    children: [
      { to: '/dictionary/statuses', icon: <LowPriorityIcon />, label: 'Статусы' },
      { to: '/dictionary/orders', icon: <ListAltIcon />, label: 'Заказы' },
      { to: '/dictionary/sketches', icon: <SendIcon />, label: 'Отправка эскизов' },
      { to: '/dictionary/mcp', icon: <ExtensionIcon />, label: 'MCP' },
    ],
  },
]

const navButtonSx = {
  borderRadius: 999,
  px: 1.25,
  py: 0.75,
  minWidth: 0,
  flexShrink: 0,
  fontSize: 13,
  '& .MuiButton-startIcon': { mr: 0.75, ml: 0 },
  '& .MuiButton-endIcon': { ml: 0.5, mr: 0 },
  '& .MuiButton-icon > :nth-of-type(1)': { fontSize: 18 },
  whiteSpace: 'nowrap',
  opacity: 0.9,
  '&.active': {
    bgcolor: 'rgba(255,255,255,0.22)',
    opacity: 1,
    boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.25)',
  },
  '&:hover': { bgcolor: 'rgba(255,255,255,0.14)' },
} as const

function NavButton({
  to,
  icon,
  label,
}: {
  to: string
  icon: ReactNode
  label: string
}) {
  return (
    <Button
      component={NavLink}
      to={to}
      startIcon={icon}
      color="inherit"
      sx={navButtonSx}
    >
      {label}
    </Button>
  )
}

function NavSectionButton({ item }: { item: NavItem }) {
  const location = useLocation()
  const navigate = useNavigate()
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)
  const active = location.pathname.startsWith(item.to)

  return (
    <>
      <Button
        startIcon={item.icon}
        endIcon={<ExpandMoreIcon />}
        color="inherit"
        onClick={(event) => setAnchorEl(event.currentTarget)}
        sx={{
          ...navButtonSx,
          ...(active
            ? {
                bgcolor: 'rgba(255,255,255,0.22)',
                opacity: 1,
                boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.25)',
              }
            : null),
        }}
      >
        {item.label}
      </Button>
      <Menu
        anchorEl={anchorEl}
        open={anchorEl !== null}
        onClose={() => setAnchorEl(null)}
      >
        {(item.children ?? []).map((child) => (
          <MenuItem
            key={child.to}
            selected={location.pathname === child.to}
            onClick={() => {
              setAnchorEl(null)
              navigate(child.to)
            }}
          >
            <ListItemIcon sx={{ minWidth: 36 }}>{child.icon}</ListItemIcon>
            <ListItemText primary={child.label} />
          </MenuItem>
        ))}
      </Menu>
    </>
  )
}

function initials(name: string): string {
  return name
    .split(' ')
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('')
}

const ORDER_COUNTRIES = {
  es: { label: 'Испания', flag: 'linear-gradient(#aa151b 25%, #f1bf00 25% 75%, #aa151b 75%)' },
  ru: { label: 'Россия', flag: 'linear-gradient(#fff 33.33%, #0039a6 33.33% 66.67%, #d52b1e 66.67%)' },
} as const

const ORDER_COUNTRY_OPTIONS: OrderCountry[] = ['es', 'ru']

function CountryFlag({ country }: { country: OrderCountry }) {
  return (
    <Box
      component="span"
      aria-hidden="true"
      sx={{
        display: 'inline-block', width: 24, height: 16, flexShrink: 0,
        background: ORDER_COUNTRIES[country].flag, border: 1, borderColor: 'divider',
      }}
    />
  )
}

interface OrderCountryPicker {
  value: OrderCountry
  onChange: (country: OrderCountry) => void
  hasNewOrder: boolean
  hasNewRevision: boolean
}

function OrderCountryMenu({ value, onChange, hasNewOrder, hasNewRevision }: OrderCountryPicker) {
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)
  const label = [
    `Страна заказов: ${ORDER_COUNTRIES[value].label}`,
    hasNewOrder && 'Новые заказы в Испании',
    hasNewRevision && 'Новые правки в Испании',
  ].filter(Boolean).join('. ')
  const dotSx = {
    position: 'absolute', right: -4, width: 8, height: 8,
    borderRadius: '50%', border: '1px solid', borderColor: 'primary.dark',
  } as const

  return (
    <>
      <Tooltip title={label}>
        <IconButton
          id="order-country-button"
          color="inherit"
          size="small"
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={Boolean(anchorEl)}
          aria-controls={anchorEl ? 'order-country-menu' : undefined}
          onClick={(event) => setAnchorEl(event.currentTarget)}
          sx={{ gap: 0.5, borderRadius: 1 }}
        >
          <CountryFlag country={value} />
          <Box component="span" aria-hidden="true" sx={{ display: 'inline-flex', position: 'relative' }}>
            <LanguageIcon fontSize="small" />
            {hasNewOrder && <Box component="span" sx={{ ...dotSx, top: -2, bgcolor: 'success.light' }} />}
            {hasNewRevision && <Box component="span" sx={{ ...dotSx, bottom: -2, bgcolor: 'warning.light' }} />}
          </Box>
        </IconButton>
      </Tooltip>
      <Menu
        anchorEl={anchorEl}
        open={Boolean(anchorEl)}
        onClose={() => setAnchorEl(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        MenuListProps={{ id: 'order-country-menu', 'aria-labelledby': 'order-country-button' }}
      >
        {ORDER_COUNTRY_OPTIONS.map((country) => (
          <MenuItem
            key={country}
            role="menuitemradio"
            aria-checked={country === value}
            selected={country === value}
            onClick={() => {
              onChange(country)
              setAnchorEl(null)
            }}
            sx={{ gap: 1 }}
          >
            <CountryFlag country={country} />
            {ORDER_COUNTRIES[country].label}
          </MenuItem>
        ))}
      </Menu>
    </>
  )
}

export default function AppLayout({
  children,
  orderCountry,
}: {
  children: ReactNode
  orderCountry?: OrderCountryPicker
}) {
  const { user, logout } = useAuth()
  const { setMobileBellSlot } = useNotifications()
  const navigate = useNavigate()
  const location = useLocation()
  const isOrdersBoardPage = location.pathname === '/orders'
  const isOrderThreadPage = /^\/orders\/[^/]+$/.test(location.pathname)
  const isNotificationsPage = location.pathname === '/notifications'
  const isWidePage = isOrdersBoardPage || isOrderThreadPage || isNotificationsPage
  const [drawerOpen, setDrawerOpen] = useState(false)

  const handleLogout = () => {
    logout()
    navigate('/login', { replace: true })
  }

  const visibleNavItems = NAV_ITEMS.filter((item) => {
    if (item.adminOnly && user?.role !== 'ADMIN') return false
    if (
      item.shiftManagement &&
      !canManageArtistShifts(user?.role, user?.scopes)
    ) {
      return false
    }
    if (
      item.requiredScopes &&
      item.requiredScopes.length > 0 &&
      !item.requiredScopes.some((scope) =>
        hasScope(user?.role, user?.scopes, scope),
      )
    ) {
      return false
    }
    return true
  })

  return (
    <Box
      sx={{
        minHeight: '100dvh',
        height: isOrdersBoardPage ? '100dvh' : 'auto',
        display: 'flex',
        flexDirection: 'column',
        overflow: isOrdersBoardPage ? 'hidden' : 'visible',
      }}
    >
      <AppBar position="sticky" color="primary">
        <Toolbar sx={{ gap: 0.75 }}>
          <IconButton
            color="inherit"
            edge="start"
            aria-label="Открыть меню"
            onClick={() => setDrawerOpen(true)}
            sx={{ display: { xs: 'inline-flex', lg: 'none' } }}
          >
            <MenuIcon />
          </IconButton>

          <Stack
            direction="row"
            alignItems="center"
            component={NavLink}
            to="/orders"
            sx={{
              mr: { xs: 0, lg: 0.75 },
              flexShrink: { xs: 1, sm: 0 },
              minWidth: 0,
              whiteSpace: 'nowrap',
              textDecoration: 'none',
              color: 'inherit',
            }}
          >
            <Box sx={{ lineHeight: 1.05, minWidth: 0 }}>
              <Typography noWrap sx={{ fontWeight: 800, fontSize: 16 }}>
                Металлити
              </Typography>
              <Typography sx={{ fontSize: 10, opacity: 0.8, display: { xs: 'none', sm: 'block' } }}>
                картины на металле
              </Typography>
            </Box>
          </Stack>

          <Stack
            direction="row"
            spacing={0.25}
            sx={{ flexGrow: 1, minWidth: 0, flexWrap: 'nowrap', display: { xs: 'none', lg: 'flex' } }}
          >
            {visibleNavItems.map((item) =>
              item.children ? (
                <NavSectionButton key={item.to} item={item} />
              ) : (
                <NavButton
                  key={item.to}
                  to={item.to}
                  icon={item.icon}
                  label={item.label}
                />
              ),
            )}
          </Stack>

          {/* Spacer for mobile/tablet where the horizontal nav is hidden */}
          <Box sx={{ flexGrow: 1, display: { xs: 'block', lg: 'none' } }} />

          <Box ref={setMobileBellSlot} sx={{ display: { xs: 'flex', lg: 'none' }, flexShrink: 0 }} />

          {user && (
            <Stack
              direction="row"
              spacing={0.75}
              alignItems="center"
              sx={{ mr: 0.25, flexShrink: 0 }}
            >
              {orderCountry && <OrderCountryMenu {...orderCountry} />}
              <Avatar
                sx={{
                  width: 30,
                  height: 30,
                  bgcolor: 'secondary.main',
                  fontSize: 14,
                }}
              >
                {initials(user.name)}
              </Avatar>
              <Box sx={{ display: { xs: 'none', sm: 'block', lg: 'none', xl: 'block' }, lineHeight: 1.1, maxWidth: 140 }}>
                <Typography variant="body2" noWrap title={user.name} sx={{ fontWeight: 600, fontSize: 13 }}>
                  {user.name}
                </Typography>
                <Chip
                  size="small"
                  label={roleLabel(user.role)}
                  sx={{
                    height: 18,
                    fontSize: 11,
                    bgcolor: 'rgba(255,255,255,0.18)',
                    color: 'inherit',
                  }}
                />
              </Box>
            </Stack>
          )}

          <Tooltip title="Выйти">
            <Button
              color="inherit"
              onClick={handleLogout}
              sx={{ minWidth: { xs: 36, sm: 'auto' }, px: 1, fontSize: 13, flexShrink: 0 }}
            >
              <LogoutIcon sx={{ fontSize: 18 }} />
              <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' }, ml: 0.75 }}>
                Выйти
              </Box>
            </Button>
          </Tooltip>
        </Toolbar>
      </AppBar>

      <Drawer
        anchor="left"
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        sx={{ display: { xs: 'block', lg: 'none' } }}
        PaperProps={{ sx: { width: 280 } }}
      >
        <Box sx={{ p: 2 }}>
          <Stack direction="row" spacing={1.25} alignItems="center">
            <Box>
              <Typography sx={{ fontWeight: 800 }}>Металлити</Typography>
              <Typography variant="caption" color="text.secondary">
                картины на металле
              </Typography>
            </Box>
          </Stack>
        </Box>
        <Divider />
        {user && (
          <>
            <Stack direction="row" spacing={1.5} alignItems="center" sx={{ px: 2, py: 1.5 }}>
              <Avatar sx={{ width: 38, height: 38, bgcolor: 'secondary.main', fontSize: 15 }}>
                {initials(user.name)}
              </Avatar>
              <Box sx={{ minWidth: 0 }}>
                <Typography variant="body2" sx={{ fontWeight: 700 }} noWrap>
                  {user.name}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {roleLabel(user.role)}
                </Typography>
              </Box>
            </Stack>
            <Divider />
          </>
        )}
        <List sx={{ flexGrow: 1, py: 1 }}>
          {visibleNavItems.map((item) => {
            const active =
              location.pathname === item.to ||
              location.pathname.startsWith(`${item.to}/`)
            if (item.children) {
              return (
                <Box key={item.to}>
                  <ListItemText
                    primary={item.label}
                    primaryTypographyProps={{
                      variant: 'overline',
                      color: 'text.secondary',
                    }}
                    sx={{ px: 3, pt: 1 }}
                  />
                  {item.children.map((child) => {
                    const childActive = location.pathname === child.to
                    return (
                      <ListItemButton
                        key={child.to}
                        onClick={() => {
                          setDrawerOpen(false)
                          navigate(child.to)
                        }}
                        selected={childActive}
                        sx={{ mx: 1, pl: 3, borderRadius: 1.5 }}
                      >
                        <ListItemIcon
                          sx={{
                            minWidth: 40,
                            color: childActive ? 'primary.main' : undefined,
                          }}
                        >
                          {child.icon}
                        </ListItemIcon>
                        <ListItemText
                          primary={child.label}
                          primaryTypographyProps={{
                            fontWeight: childActive ? 700 : 500,
                          }}
                        />
                      </ListItemButton>
                    )
                  })}
                </Box>
              )
            }
            return (
              <ListItemButton
                key={item.to}
                onClick={() => {
                  setDrawerOpen(false)
                  navigate(item.to)
                }}
                selected={active}
                sx={{ mx: 1, borderRadius: 1.5 }}
              >
                <ListItemIcon sx={{ minWidth: 40, color: active ? 'primary.main' : undefined }}>
                  {item.icon}
                </ListItemIcon>
                <ListItemText
                  primary={item.label}
                  primaryTypographyProps={{ fontWeight: active ? 700 : 500 }}
                />
              </ListItemButton>
            )
          })}
        </List>
        <Divider />
        <Box sx={{ p: 1.5 }}>
          <Button
            fullWidth
            color="inherit"
            startIcon={<LogoutIcon />}
            onClick={() => {
              setDrawerOpen(false)
              handleLogout()
            }}
            sx={{ justifyContent: 'flex-start', px: 2 }}
          >
            Выйти
          </Button>
        </Box>
      </Drawer>

      <Container
        maxWidth={isWidePage ? false : 'lg'}
        sx={{
          flexGrow: 1,
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
          overflow: isOrdersBoardPage ? 'hidden' : 'visible',
          py: { xs: 2, sm: 3 },
          px: isWidePage ? { xs: 2, sm: 3 } : undefined,
        }}
      >
        {children}
      </Container>
    </Box>
  )
}
