"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { AuthProvider, useAuth } from "@/hooks/use-auth";
import { Sidebar } from "@/components/layout/sidebar";
import { Header } from "@/components/layout/header";
import { OfflineBar } from "@/components/layout/offline-bar";
import { PresenceHeartbeat } from "@/components/presence/presence-heartbeat";
import { CallProvider } from "@/components/calls/call-provider";
import { ActiveCallBar, IncomingCalls } from "@/components/calls/call-ui";

// Auth-gated dashboard shell. Extracted from the layout so the layout
// itself can stay a server component and export metadata (noindex) —
// client components can't export Next's metadata object.

function DashboardShellInner({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const router = useRouter();
  const isBroadcastWizard = usePathname() === "/broadcasts/new";

  // Sidebar drawer state — only used on mobile. On lg+ the sidebar is
  // always visible and this stays at `false` (ignored by the component).
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);

  useEffect(() => {
    if (!loading && !user) {
      router.push("/login");
    }
  }, [user, loading, router]);

  if (loading) {
    return (
      <div className="flex h-dvh items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          <p className="text-sm text-muted-foreground">Loading...</p>
        </div>
      </div>
    );
  }

  if (!user) return null;

  return (
    <CallProvider>
    <div className="flex h-dvh overflow-hidden bg-background">
      {/* Reports this tab's online/away presence once we know a user is
          signed in. Headless — renders nothing. */}
      <PresenceHeartbeat />
      <Sidebar open={sidebarOpen} onClose={closeSidebar} />
      <div className="flex flex-1 flex-col overflow-hidden">
        <Header onOpenSidebar={() => setSidebarOpen(true)} />
        {/* Mobile app only: no connection, or showing the saved copy. */}
        <OfflineBar />
        {/* The WhatsApp call this tab is on, if any. */}
        <ActiveCallBar />
        {/* Thinner horizontal padding on mobile so cards have room to breathe. */}
        <main className={`flex-1 overflow-y-auto p-4 sm:p-6 ${isBroadcastWizard ? "flex flex-col pb-0 sm:pb-0" : ""}`}>{children}</main>
      </div>
      {/* Customers calling right now: Answer or Decline. */}
      <IncomingCalls />
    </div>
    </CallProvider>
  );
}

export function DashboardShell({ children }: { children: React.ReactNode }) {
  return (
    <AuthProvider>
      <DashboardShellInner>{children}</DashboardShellInner>
    </AuthProvider>
  );
}
