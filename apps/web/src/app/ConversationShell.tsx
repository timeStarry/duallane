import React from "react";
import { useLaneStore } from "@/entities/lane/store";
import { observeOpenMedia } from "@/entities/workspace/open-media";
import { useWorkspaceStore } from "@/entities/workspace/store";
import { TooltipProvider } from "@/shared/ui";
import { CommandSearchModal } from "@/widgets/CommandSearchModal";
import { ContactsModal } from "@/widgets/ContactsModal";
import { MemberProfileModal } from "@/widgets/MemberProfileModal";
import { ConversationSidebar } from "@/widgets/ConversationSidebar";
import { EmoteGlobalModals } from "@/widgets/EmoteSystem";
import { InspectorPane } from "@/widgets/InspectorPane";
import { PrimaryRail } from "@/widgets/PrimaryRail";
import { SystemAnnouncementModal } from "@/widgets/SystemAnnouncementModal";
import { TimelinePane } from "@/widgets/TimelinePane";
import { WorkspaceLogoutWarning } from "@/widgets/WorkspaceLogoutWarning";

const SettingsModal = React.lazy(() =>
  import("@/widgets/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);
const MediaLightbox = React.lazy(() =>
  import("@/widgets/MediaLightbox").then((m) => ({ default: m.MediaLightbox }))
);
const SpaceAdminConsole = React.lazy(() =>
  import("@/widgets/SpaceAdminConsole").then((m) => ({ default: m.SpaceAdminConsole }))
);

export default function ConversationShell() {
  React.useLayoutEffect(observeOpenMedia, []);
  const sessionEpoch = useWorkspaceStore((state) => state.sessionEpoch);
  const contactsOpen = useLaneStore((state) => state.contactsOpen);
  const profileModalUserId = useLaneStore((state) => state.profileModalUserId);
  const settingsOpen = useLaneStore((state) => state.settingsOpen);
  const lightboxOpen = useLaneStore((state) => state.lightboxOpen);
  const adminConsoleOpen = useLaneStore((state) => state.adminConsoleOpen);
  const isSpaceManager = useWorkspaceStore((state) => state.isPreviewMode ||
    (state.authStatus === "authenticated" && (state.currentUser?.role === "owner" || state.currentUser?.role === "admin")));

  return (
    <TooltipProvider delayDuration={240}>
      <main
        aria-label="DualLane 工作台"
        className="dl-canvas-ambient relative flex max-compact:flex-col h-dvh w-screen overflow-hidden text-dl-text-primary"
      >
        <WorkspaceLogoutWarning />
        <React.Fragment key={sessionEpoch}>
          <PrimaryRail />
          <ConversationSidebar />
        </React.Fragment>
        <TimelinePane />
        <InspectorPane key={`inspector-${sessionEpoch}`} />
        <CommandSearchModal />
        {contactsOpen && <ContactsModal />}
        {profileModalUserId && <MemberProfileModal />}
        <React.Fragment key={`account-${sessionEpoch}`}>
          <EmoteGlobalModals />
          <SystemAnnouncementModal />
        </React.Fragment>
        {settingsOpen && (
          <React.Suspense fallback={null}>
            <SettingsModal />
          </React.Suspense>
        )}
        {lightboxOpen && (
          <React.Suspense fallback={null}>
            <MediaLightbox />
          </React.Suspense>
        )}
        {isSpaceManager && adminConsoleOpen && (
          <React.Suspense fallback={null}>
            <SpaceAdminConsole />
          </React.Suspense>
        )}
      </main>
    </TooltipProvider>
  );
}
