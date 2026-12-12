'use client';

import Image from 'next/image';
import Link from 'next/link';
import packageJson from '../../../package.json';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { NavigationIcon } from './navigation-icon';
import { useAuth } from '@/hooks/use-auth';
import { useTotalUnread } from '@/hooks/use-total-unread';
import { useUnreadNotifications } from '@/hooks/use-unread-notifications';
import { usePendingTemplates } from '@/hooks/use-pending-templates';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  Bell,
  Bot,
  Crown,
  FileText,
  GitBranch,
  LayoutDashboard,
  MessageSquare,
  Radio,
  Settings,
  Shield,
  User,
  UserCog,
  Users,
  Workflow,
  X,
  Zap,
} from 'lucide-react';
import type { AccountRole } from '@/lib/auth/roles';

// Per-role chip metadata used in the sidebar's account strip + the
// Members tab roster. Keeping this near both consumers in a single
// place avoids drift between the two surfaces — when a designer
// wants to recolour "agent" rows, this is the one diff.
const ROLE_CHIP: Record<
  AccountRole,
  { icon: typeof Crown; labelKey: string; className: string }
> = {
  owner: {
    icon: Crown,
    labelKey: 'roleOwner',
    // Amber: scarce, immutable, "the boss" — gets visual emphasis.
    className: 'border-amber-500/40 bg-amber-500/10 text-amber-300',
  },
  admin: {
    icon: Shield,
    labelKey: 'roleAdmin',
    // Primary-tinted: significant but not as scarce as owner.
    className: 'border-primary/40 bg-primary/10 text-primary',
  },
  agent: {
    icon: UserCog,
    labelKey: 'roleAgent',
    // Neutral slate: the operational default.
    className: 'border-border bg-muted text-foreground',
  },
  viewer: {
    icon: User,
    labelKey: 'roleViewer',
    // Muted slate: read-only role; visually quieter than agent.
    className: 'border-border bg-card text-muted-foreground',
  },
  replier: {
    icon: UserCog,
    labelKey: 'roleReplier',
    className:
      'border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-300',
  },
};

interface NavItem {
  href: string;
  labelKey: string;
  icon: typeof LayoutDashboard;
  /**
   * When true, the nav row renders a small "Beta" chip after the label.
   * Purely informational — doesn't affect routing or access.
   */
  beta?: boolean;
}

const navItems: NavItem[] = [
  { href: '/inbox', labelKey: 'inbox', icon: MessageSquare },
  { href: '/contacts', labelKey: 'contacts', icon: Users },
  { href: '/templates', labelKey: 'templates', icon: FileText },
  { href: '/broadcasts', labelKey: 'broadcasts', icon: Radio },
];

const bottomNavItems = [
  { href: '/dashboard', labelKey: 'dashboard', icon: LayoutDashboard },
  { href: '/notifications', labelKey: 'notifications', icon: Bell },
  { href: '/pipelines', labelKey: 'pipelines', icon: GitBranch },
  { href: '/automations', labelKey: 'automations', icon: Zap },
  { href: '/flows', labelKey: 'flows', icon: Workflow, beta: true },
  { href: '/agents', labelKey: 'aiAgents', icon: Bot },
  { href: '/settings', labelKey: 'settings', icon: Settings },
];

// TODO: replace with the real support link and a version sourced from
// package.json (or an env var injected at build time) once confirmed.
const SUPPORT_WA = process.env.NEXT_PUBLIC_SUPPORT_WHATSAPP || 'https://wa.me/';
const APP_VERSION = `v${packageJson.version}`;

interface SidebarProps {
  /** Controlled on mobile by the Header's hamburger button. Ignored on lg+. */
  open?: boolean;
  onClose?: () => void;
}

import { useTranslations } from 'next-intl';

export function Sidebar({ open = false, onClose }: SidebarProps) {
  const t = useTranslations('Sidebar');
  const pathname = usePathname();
  const { accountId, accountRole } = useAuth();
  const [whatsappProfile, setWhatsappProfile] = useState<{
    accountId: string;
    name?: string | null;
    avatarUrl?: string | null;
  } | null>(null);
  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    const refresh=()=>fetch('/api/whatsapp/profile', {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((profile) => {
        if (profile && !controller.signal.aborted)
          setWhatsappProfile({ accountId, ...profile });
      })
      .catch(() => {});
    void refresh();
    window.addEventListener('whatsapp-profile',refresh);
    return () => {controller.abort();window.removeEventListener('whatsapp-profile',refresh)};
  }, [accountId]);
  const totalUnread = useTotalUnread();
  const identity =
    whatsappProfile?.accountId === accountId ? whatsappProfile : null;
  const accountName =
    identity?.name || 'WhatsApp';
  const whatsappAvatarUrl = identity?.avatarUrl || null;
  const whatsappInitial = accountName ? accountName.charAt(0).toUpperCase() : '?';
  const unreadNotifications = useUnreadNotifications();
  const pendingTemplates = usePendingTemplates();

  // Close the drawer when route changes — users opened it to navigate,
  // so once they pick a destination the drawer should get out of the way.
  useEffect(() => {
    onClose?.();
    // Only pathname drives this — onClose identity doesn't need to re-run it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  // Lock body scroll and allow Escape to close while the drawer is open on
  // mobile. No-ops on desktop because the sidebar isn't positioned there.
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  return (
    <>
      {/* Backdrop — only exists on mobile and only when open. Clicking
          it closes the drawer. Hidden from lg+ since the sidebar is
          part of the main flex row there. */}
      <button
        type="button"
        aria-label={t('closeMenu')}
        onClick={onClose}
        className={cn(
          'bg-background/70 fixed inset-0 z-30 backdrop-blur-sm transition-opacity lg:hidden',
          open
            ? 'pointer-events-auto opacity-100'
            : 'pointer-events-none opacity-0'
        )}
      />

      <aside
        className={cn(
          // Mobile: fixed drawer that slides in from the left.
          'border-border bg-card fixed inset-y-0 left-0 z-40 flex h-full w-64 flex-col border-r',
          'transition-transform duration-200 ease-out will-change-transform',
          open ? 'translate-x-0' : '-translate-x-full',
          // Desktop: static, always visible — reset all the mobile framing.
          'lg:static lg:z-0 lg:w-60 lg:translate-x-0 lg:transition-none'
        )}
        aria-label="Primary"
      >
        {/* Logo row. On mobile we put a close button here; on desktop the
            close button is hidden since the sidebar is always-visible. */}
        <div className="border-border flex h-14 shrink-0 items-center justify-between gap-2 border-b px-4">
          <Link href={navItems[0].href} className="flex items-center gap-2">
            <Image src="/favicon.ico" alt="favicon" width={32} height={32} />
            <span className="text-foreground text-sm font-semibold">
              Peter2
            </span>
          </Link>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('closeMenu')}
            className="text-muted-foreground hover:bg-muted hover:text-foreground flex h-9 w-9 items-center justify-center rounded-md lg:hidden"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Main navigation */}
        <nav className="flex flex-1 flex-col overflow-y-auto px-3 py-4">
          <ul className="flex flex-col gap-1">
            {navItems.map((item) => {
              const isActive =
                pathname === item.href ||
                (item.href !== '/dashboard' && pathname.startsWith(item.href));

              const showUnreadBadge = item.href === '/inbox' && totalUnread > 0;

              const showNotificationBadge =
                item.href === '/notifications' && unreadNotifications > 0;

              // Same "stays visible while active" reasoning as the
              // notifications badge — pending review state, not "currently
              // viewing this section".
              const showPendingTemplatesBadge =
                item.href === '/templates' && pendingTemplates > 0;

              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    className={cn(
                      // Taller on mobile so fingers can hit the row reliably (≥44px).
                      'flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors lg:py-2',
                      isActive
                        ? 'bg-primary/10 text-primary'
                        : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                    )}
                  >
                    <NavigationIcon icon={item.icon} />
                    <span className="flex-1">{t(item.labelKey as string)}</span>
                    {item.beta && (
                      <span
                        aria-label={t('beta')}
                        className="rounded-full border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[9px] font-semibold tracking-wider text-amber-300 uppercase"
                      >
                        {t('beta')}
                      </span>
                    )}
                    {showUnreadBadge && (
                      <span
                        aria-label={t('unreadMessages', {
                          count: totalUnread,
                        })}
                        className="bg-primary text-primary-foreground flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[10px] font-semibold"
                      >
                        {totalUnread > 99 ? '99+' : totalUnread}
                      </span>
                    )}
                    {showNotificationBadge && (
                      <span
                        aria-label={t('unreadNotifications', {
                          count: unreadNotifications,
                        })}
                        className="bg-primary text-primary-foreground flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[10px] font-semibold"
                      >
                        {unreadNotifications > 9 ? '9+' : unreadNotifications}
                      </span>
                    )}
                    {showPendingTemplatesBadge && (
                      <span
                        aria-label={`${pendingTemplates} template${pendingTemplates === 1 ? '' : 's'} pending review`}
                        className="bg-primary text-primary-foreground flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[10px] font-semibold"
                      >
                        {pendingTemplates > 9 ? '9+' : pendingTemplates}
                      </span>
                    )}
                  </Link>
                </li>
              );
            })}
          </ul>

          <ul className="mt-auto flex flex-col gap-1 pt-4">
            {bottomNavItems.map((item) => {
              const isActive = pathname.startsWith(item.href);
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    className={cn(
                      'flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors lg:py-2',
                      isActive
                        ? 'bg-primary/10 text-primary'
                        : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                    )}
                  >
                    <NavigationIcon icon={item.icon} />
                    {t(item.labelKey as string)}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>

        {/* User section */}
        <div className="border-border shrink-0 border-t p-3">
          <div className="text-muted-foreground mb-2 flex items-center gap-2 px-3 text-xs">
            <Avatar className="size-5 shrink-0">
              {whatsappAvatarUrl ? (
                <AvatarImage src={whatsappAvatarUrl} alt={accountName} />
              ) : null}
              <AvatarFallback className="bg-primary/10 text-primary text-[9px] font-medium">
                {whatsappInitial}
              </AvatarFallback>
            </Avatar>
            {/* `title=` exposes the full name on hover when it
                  gets truncated (long names + narrow sidebars).
                  Cheap a11y win. */}
            <span className="truncate" title={accountName}>
              {accountName}
            </span>
            {accountRole
              ? // Always render the chip — owners used to be
                // invisible here, which made them indistinguishable
                // from admins at a glance. Now everyone sees their
                // role (with a colour cue) regardless of tier.
                (() => {
                  const meta = ROLE_CHIP[accountRole];
                  const Icon = meta.icon;
                  return (
                    <span
                      className={`ml-auto inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium tracking-wider uppercase ${meta.className}`}
                    >
                      <Icon className="size-3" />
                      {t(meta.labelKey as string)}
                    </span>
                  );
                })()
              : null}
          </div>
        </div>

        {/* Support / WhatsApp */}
        <div className="border-border shrink-0 px-3">
          <p className="text-muted-foreground mb-1.5 px-0.5 text-center text-[11px] leading-snug">
            {t('supportHint')}
          </p>
          <a
            href={SUPPORT_WA}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-center gap-1.5 rounded-lg border border-emerald-600/25 bg-emerald-600/[0.06] px-3 py-2 text-sm font-medium text-emerald-500 transition-colors hover:bg-emerald-600/10"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="12"
              height="12"
              viewBox="4 4 16 16"
              fill="currentColor"
            >
              <g transform="scale(1.5) translate(-4 -4)">
                <path d="M12.031 6.172c-3.181 0-5.767 2.586-5.768 5.766-.001 1.298.38 2.27 1.019 3.287l-.582 2.128 2.182-.573c.978.58 1.911.928 3.145.929 3.178 0 5.767-2.587 5.768-5.766.001-3.187-2.575-5.77-5.764-5.771zm3.392 8.244c-.144.405-.837.774-1.17.824-.299.045-.677.063-1.092-.069-.252-.08-.575-.187-.988-.365-1.739-.751-2.874-2.502-2.961-2.617-.087-.116-.708-.94-.708-1.793s.448-1.273.607-1.446c.159-.173.346-.217.462-.217l.332.006c.106.005.249-.04.39.298.144.347.491 1.2.534 1.287.043.087.072.188.014.304-.058.116-.087.188-.173.289l-.26.304c-.087.086-.177.18-.076.354.101.174.449.741.964 1.201.662.591 1.221.774 1.394.86s.274.072.376-.043c.101-.116.433-.506.549-.68.116-.173.231-.145.39-.087s1.011.477 1.184.564c.173.087.289.129.332.202.043.073.043.423-.101.827z" />
              </g>
            </svg>
            {t('supportLabel')}
          </a>
        </div>

        {/* Version badge */}
        <div className="flex shrink-0 justify-center pt-2 pb-3">
          <span className="inline-flex items-center rounded-full border border-red-600/25 bg-red-600/10 px-2.5 py-0.5 font-mono text-[10px] font-bold tracking-wide text-red-500">
            {APP_VERSION}
          </span>
        </div>
      </aside>
    </>
  );
}
