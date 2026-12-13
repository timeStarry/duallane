import React, { useEffect, useRef, useState } from "react";
import {
  Bot,
  Building2,
  Camera,
  Check,
  Copy,
  EyeOff,
  Palette,
  Plus,
  MonitorSmartphone,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Smile,
  Trash2,
  User,
} from "lucide-react";
import {
  ACCENT_IDS,
  DESIGN_TOKENS,
  type AccentId,
  type ThemePreference,
} from "@duallane/design-tokens";
import { useEmoteStore } from "@/entities/emote/store";
import { useLaneStore, type SettingsTab } from "@/entities/lane/store";
import { useWorkspaceStore } from "@/entities/workspace/store";
import { apiV1 } from "@/shared/lib/api-v1";
import {
  useDisplayPrefsStore,
  type DisplayPrefsScope,
} from "@/shared/lib/display-prefs";
import { useThemeStore, type TransparencyMode } from "@/shared/theme/vibrancy";
import {
  Avatar,
  BrandLogo,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  SegmentedControl,
  Switch,
} from "@/shared/ui";
import { BotSettingsPanel } from "@/widgets/BotSettingsPanel";
import { AndroidLoginGuide, DeviceSettings } from "./DeviceSettings";
import { WorkspaceEmailSettings } from "./WorkspaceEmailSettings";
import { PrivateRoomAction } from "./PrivateRoomAction";
import { EmoteStudioPanel } from "@/widgets/EmoteSystem";

const TABS: Array<{
  id: SettingsTab;
  label: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
}> = [
  { id: "appearance", label: "外观", icon: Palette },
  { id: "profile", label: "个人", icon: User },
  { id: "emotes", label: "表情", icon: Smile },
  { id: "devices", label: "设备", icon: MonitorSmartphone },
  { id: "qr", label: "手机登录", icon: Smartphone },
  { id: "bots", label: "机器人", icon: Bot },
];

export function SettingsModal() {
  const {
    settingsOpen,
    closeSettings,
    settingsTab,
    setSettingsTab,
    setActiveLane,
    openAdminConsole,
  } = useLaneStore();
  const {
    preference,
    accent,
    transparency,
    reducedMotion,
    setPreference,
    setAccent,
    setTransparency,
    setReducedMotion,
  } = useThemeStore();
  const {
    isPreviewMode,
    authStatus,
    currentUser,
    sessionEpoch,
    userPreferences,
    updateUserPreferences,
    updateMyProfile,
    uploadMyAvatar,
    deleteMyAvatar,
  } = useWorkspaceStore();
  const {
    hydrated: emoteHydrated,
    settings: emoteSettings,
    loadEmoteState,
    updateSettingsPatch,
  } = useEmoteStore();
  const {
    collapseImagesByDefault,
    collapseStickersByDefault,
    collapseLongMessagesByDefault,
    displayPrefsScope,
    setScope: setDisplayPrefsScope,
    updateDisplayPref,
  } = useDisplayPrefsStore();

  const isAuthenticated =
    isPreviewMode || (authStatus === "authenticated" && Boolean(currentUser));
  const visibleTabs = isAuthenticated
    ? TABS
    : TABS.filter((tab) => tab.id === "appearance" || tab.id === "profile");

  useEffect(() => {
    if (settingsOpen && isAuthenticated && !emoteHydrated) {
      void loadEmoteState(isPreviewMode);
    }
  }, [emoteHydrated, isAuthenticated, isPreviewMode, loadEmoteState, settingsOpen]);

  // Profile Nickname & Avatar editing state (A2)
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const [nicknameDraftByUser, setNicknameDraftByUser] = useState<Record<string, string>>({});
  const [bioDraftByUser, setBioDraftByUser] = useState<Record<string, string>>({});
  const [statusTextDraftByUser, setStatusTextDraftByUser] = useState<Record<string, string>>({});
  const [profileBusy, setProfileBusy] = useState<"" | "nickname" | "bio" | "avatar" | "deleteAvatar">("");
  const [profileError, setProfileError] = useState("");
  const [profileFeedback, setProfileFeedback] = useState("");

  const bioDraft = currentUser?.id
    ? bioDraftByUser[currentUser.id] ?? (currentUser.bio || "")
    : "";
  const statusTextDraft = currentUser?.id
    ? statusTextDraftByUser[currentUser.id] ?? (currentUser.statusText || "")
    : "";

  const handleSaveBioAndStatus = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentUser) return;
    setProfileError("");
    setProfileFeedback("");
    setProfileBusy("bio");
    try {
      const saved = await updateUserPreferences({
        bio: bioDraft.trim(),
        statusText: statusTextDraft.trim(),
      });
      if (!saved) return;
      await useWorkspaceStore.getState().bootstrapWorkspace();
      setBioDraftByUser((prev) => {
        const next = { ...prev };
        delete next[currentUser.id];
        return next;
      });
      setStatusTextDraftByUser((prev) => {
        const next = { ...prev };
        delete next[currentUser.id];
        return next;
      });
      setProfileFeedback("个人简介与状态已保存");
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : "保存简介失败");
    } finally {
      setProfileBusy("");
    }
  };

  const activeUserId = currentUser?.id || "";
  const baseNickname = currentUser?.nickname || currentUser?.displayName || "";
  const nicknameDraft = activeUserId
    ? nicknameDraftByUser[activeUserId] ?? baseNickname
    : "";

  const handleSaveNickname = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = nicknameDraft.trim();
    if (!trimmed || !currentUser) return;
    setProfileError("");
    setProfileFeedback("");
    setProfileBusy("nickname");
    try {
      await updateMyProfile({ nickname: trimmed });
      setNicknameDraftByUser((prev) => {
        const next = { ...prev };
        delete next[currentUser.id];
        return next;
      });
      setProfileFeedback("个人昵称已保存");
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : "保存昵称失败");
    } finally {
      setProfileBusy("");
    }
  };

  const handleAvatarFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      setProfileError("头像文件大小不能超过 10 MB");
      return;
    }
    setProfileError("");
    setProfileFeedback("");
    setProfileBusy("avatar");
    try {
      await uploadMyAvatar(file);
      setProfileFeedback("个人头像已更新");
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : "上传头像失败");
    } finally {
      setProfileBusy("");
    }
  };

  const handleRemoveAvatar = async () => {
    setProfileError("");
    setProfileFeedback("");
    setProfileBusy("deleteAvatar");
    try {
      await deleteMyAvatar();
      setProfileFeedback("已恢复默认头像");
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : "移除头像失败");
    } finally {
      setProfileBusy("");
    }
  };

  const [generatedInviteCode, setGeneratedInviteCode] = useState<string>("");
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [inviteError, setInviteError] = useState<string>("");

  const canManageInvites =
    isPreviewMode || currentUser?.role === "owner" || currentUser?.role === "admin";

  const handleCreateInvite = async () => {
    setInviteError("");
    setCreatingInvite(true);
    try {
      if (isPreviewMode) {
        setGeneratedInviteCode(`DL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`);
        return;
      }
      const res = await apiV1.createInvite({
        defaultRole: "member",
        maxUses: 10,
        expiresInHours: 72,
      });
      const code = res.invite?.code || res.code || "";
      if (code) {
        setGeneratedInviteCode(code);
      }
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : "生成邀请码失败");
    } finally {
      setCreatingInvite(false);
    }
  };

  useEffect(() => {
    if (!isAuthenticated && settingsTab !== "appearance" && settingsTab !== "profile") {
      setSettingsTab("profile");
    }
  }, [isAuthenticated, settingsTab, setSettingsTab]);

  const panelScrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (panelScrollRef.current) {
      panelScrollRef.current.scrollTop = 0;
    }
  }, [settingsTab]);

  const syncAccountPrefs = isAuthenticated
    ? (patch: Record<string, unknown>) => void updateUserPreferences(patch)
    : undefined;

  return (
    <Dialog
      open={settingsOpen}
      onOpenChange={(open) => {
        if (!open) closeSettings();
      }}
    >
      <DialogContent size="lg" className="p-0 overflow-hidden">
        <DialogHeader className="bg-dl-surface-subtle/35 shrink-0">
          <DialogTitle className="flex items-center gap-2.5">
            <BrandLogo size={24} withTile />
            <span className="tracking-[-0.025em]">设置</span>
          </DialogTitle>
          <DialogDescription className="sr-only">
            外观、阅读折叠、个人资料、通知、设备与机器人设置
          </DialogDescription>
        </DialogHeader>
        <div className="flex max-compact:flex-col h-[min(580px,calc(86dvh-72px))] min-h-0">
          <nav
            aria-label="设置分类"
            className="w-44 max-compact:w-full shrink-0 border-r max-compact:border-r-0 max-compact:border-b border-dl-border-hairline bg-dl-surface-subtle/40 p-3.5 max-compact:p-2.5 flex flex-col max-compact:flex-row max-compact:flex-wrap max-compact:max-h-[36dvh] gap-1 overflow-y-auto"
          >
            {visibleTabs.map((tab) => {
              const Icon = tab.icon;
              return (
                <Button
                  key={tab.id}
                  variant={settingsTab === tab.id ? "primary" : "ghost"}
                  size="sm"
                  className="w-full max-compact:w-auto max-compact:min-h-11 justify-start gap-2 shrink-0"
                  aria-current={settingsTab === tab.id ? "page" : undefined}
                  onClick={() => setSettingsTab(tab.id)}
                >
                  <Icon className="size-4 shrink-0" strokeWidth={1.85} />
                  {tab.label}
                </Button>
              );
            })}
          </nav>

          <div
            ref={panelScrollRef}
            data-testid="settings-modal-scroll-pane"
            className="dl-scroll flex-1 min-w-0 min-h-0 overflow-y-auto p-6 max-compact:p-4 [scrollbar-gutter:stable]"
          >
            {settingsTab === "appearance" && (
              <div className="space-y-5">
                <div className="space-y-2">
                  <div className="text-sm font-semibold text-dl-text-primary">明暗模式</div>
                  <SegmentedControl
                    label="明暗模式"
                    value={preference}
                    onValueChange={(v) => setPreference(v as ThemePreference)}
                    options={[
                      { value: "system", label: "跟随系统" },
                      { value: "light", label: "浅色" },
                      { value: "dark", label: "深色" },
                    ]}
                  />
                </div>

                <div className="space-y-2">
                  <div className="text-sm font-semibold text-dl-text-primary">主题色</div>
                  <SegmentedControl
                    label="主题色"
                    value={accent}
                    onValueChange={(v) => setAccent(v as AccentId)}
                    options={ACCENT_IDS.map((id) => ({
                      value: id,
                      label: DESIGN_TOKENS.accents[id].label,
                      icon: (
                        <span
                          data-testid={`theme-swatch-${id}`}
                          aria-hidden="true"
                          className="size-2.5 shrink-0 rounded-full ring-1 ring-black/15"
                          style={{ backgroundColor: DESIGN_TOKENS.accents[id].swatch }}
                        />
                      ),
                    }))}
                  />
                </div>

                <div className="space-y-2">
                  <div className="text-sm font-semibold text-dl-text-primary">材质通透度</div>
                  <SegmentedControl
                    label="材质通透度"
                    value={transparency}
                    onValueChange={(v) => setTransparency(v as TransparencyMode)}
                    options={[
                      { value: "glass", label: "毛玻璃" },
                      { value: "solid", label: "纯色" },
                    ]}
                  />
                </div>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <div className="text-sm font-semibold text-dl-text-primary">减弱动态效果</div>
                  <Switch
                    label="减弱动态效果"
                    checked={reducedMotion}
                    onCheckedChange={setReducedMotion}
                  />
                </div>

                {/* Boss-Key / Auto-Hide Media & Long Messages (A1) */}
                <div className="rounded-2xl border border-dl-border-hairline bg-dl-surface-subtle/35 p-4 space-y-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-1.5 text-sm font-semibold text-dl-text-primary">
                        <EyeOff className="size-3.5 text-dl-lane-shared" strokeWidth={1.9} />
                        <span>内容默认折叠（防窥 / 清爽阅读）</span>
                      </div>
                      <div className="text-xs text-dl-text-tertiary">
                        默认仅对当前浏览器生效，办公电脑折叠图片与贴纸不会影响私人手机
                      </div>
                    </div>
                    {isAuthenticated && (
                      <SegmentedControl
                        label="折叠设置生效范围"
                        value={displayPrefsScope}
                        onValueChange={(v) =>
                          setDisplayPrefsScope(
                            v as DisplayPrefsScope,
                            userPreferences,
                            syncAccountPrefs
                          )
                        }
                        options={[
                          { value: "device", label: "仅本机" },
                          { value: "account", label: "跟随账号" },
                        ]}
                      />
                    )}
                  </div>

                  <div className="space-y-2.5 border-t border-dl-border-hairline pt-3">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-xs font-semibold text-dl-text-primary">
                          默认折叠聊天图片
                        </div>
                        <div className="text-[11px] text-dl-text-tertiary">
                          显示为「[图片 · 点击展开]」毛玻璃胶囊，按需点击查看
                        </div>
                      </div>
                      <Switch
                        label="默认折叠聊天图片"
                        checked={collapseImagesByDefault}
                        onCheckedChange={(checked) =>
                          updateDisplayPref({ collapseImagesByDefault: checked }, syncAccountPrefs)
                        }
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-xs font-semibold text-dl-text-primary">
                          默认折叠贴纸表情
                        </div>
                        <div className="text-[11px] text-dl-text-tertiary">
                          大号贴纸默认收起为「[贴纸 · 点击展开]」
                        </div>
                      </div>
                      <Switch
                        label="默认折叠贴纸表情"
                        checked={collapseStickersByDefault}
                        onCheckedChange={(checked) =>
                          updateDisplayPref(
                            { collapseStickersByDefault: checked },
                            syncAccountPrefs
                          )
                        }
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-xs font-semibold text-dl-text-primary">
                          默认折叠超长消息
                        </div>
                        <div className="text-[11px] text-dl-text-tertiary">
                          超过 12 行或 600 字的消息仅预览前 6 行，支持行内展开全文
                        </div>
                      </div>
                      <Switch
                        label="默认折叠超长消息"
                        checked={collapseLongMessagesByDefault}
                        onCheckedChange={(checked) =>
                          updateDisplayPref(
                            { collapseLongMessagesByDefault: checked },
                            syncAccountPrefs
                          )
                        }
                      />
                    </div>

                    {isAuthenticated && (
                      <div className="flex items-center justify-between gap-3 border-t border-dl-border-hairline pt-2.5">
                        <div>
                          <div className="text-xs font-semibold text-dl-text-primary">
                            群聊回复消息时自动 @对方
                          </div>
                          <div className="text-[11px] text-dl-text-tertiary">
                            引用回复群友消息时自动前置 @提及，确保对方收到提醒
                          </div>
                        </div>
                        <Switch
                          label="群聊回复消息时自动 @对方"
                          checked={Boolean(emoteSettings.replyAutoMention)}
                          onCheckedChange={(checked) =>
                            void updateSettingsPatch({ replyAutoMention: checked }, isPreviewMode)
                          }
                        />
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {settingsTab === "profile" &&
              (isAuthenticated && currentUser ? (
                <div className="space-y-4">
                  {/* Profile Avatar & Nickname Editor (A2) */}
                  <div className="rounded-2xl border border-dl-border-hairline p-4 space-y-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-3.5 min-w-0">
                        <div className="relative shrink-0">
                          <input
                            ref={avatarInputRef}
                            type="file"
                            accept="image/jpeg,image/png,image/webp,image/gif"
                            aria-label="上传自定义头像"
                            className="sr-only"
                            onChange={(e) => void handleAvatarFileSelect(e)}
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            disabled={Boolean(profileBusy)}
                            aria-label="点击更换个人头像"
                            onClick={() => avatarInputRef.current?.click()}
                            className="group relative h-auto w-auto rounded-full p-0 hover:bg-transparent"
                          >
                            <Avatar
                              name={currentUser.displayName || "当前成员"}
                              src={currentUser.avatarUrl}
                              size="lg"
                            />
                            <span className="absolute -bottom-0.5 -right-0.5 flex size-6 items-center justify-center rounded-full border border-dl-border-hairline bg-surface text-dl-text-primary shadow-xs group-hover:text-dl-lane-shared">
                              <Camera className="size-3.5" strokeWidth={2} />
                            </span>
                          </Button>
                        </div>

                        <div className="min-w-0">
                          <div className="truncate text-sm font-semibold text-dl-text-primary">
                            {currentUser.displayName || "当前成员"}
                          </div>
                          <div className="text-xs text-dl-text-tertiary">
                            {currentUser.handle ? `@${currentUser.handle} · ` : ""}
                            {currentUser.role === "owner"
                              ? "空间所有者"
                              : currentUser.role === "admin"
                              ? "空间管理员"
                              : "空间成员"}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          busy={profileBusy === "avatar"}
                          disabled={Boolean(profileBusy)}
                          className="gap-1.5"
                          onClick={() => avatarInputRef.current?.click()}
                        >
                          <Camera className="size-3.5" strokeWidth={1.9} />
                          更换头像
                        </Button>
                        {currentUser.avatarUrl && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            busy={profileBusy === "deleteAvatar"}
                            disabled={Boolean(profileBusy)}
                            className="gap-1 text-dl-text-secondary hover:text-dl-danger"
                            onClick={() => void handleRemoveAvatar()}
                          >
                            <Trash2 className="size-3.5" strokeWidth={1.85} />
                            移除
                          </Button>
                        )}
                      </div>
                    </div>

                    <form
                      onSubmit={(e) => void handleSaveNickname(e)}
                      className="space-y-1.5 border-t border-dl-border-hairline pt-3"
                    >
                      <label className="block text-xs font-semibold text-dl-text-secondary">
                        空间显示昵称
                      </label>
                      <div className="flex max-narrow:flex-col gap-2">
                        <Input
                          value={nicknameDraft}
                          onChange={(e) =>
                            setNicknameDraftByUser((prev) => ({
                              ...prev,
                              [currentUser.id]: e.target.value,
                            }))
                          }
                          placeholder="输入你的空间昵称"
                          aria-label="空间显示昵称"
                          maxLength={32}
                          className="flex-1"
                        />
                        <Button
                          type="submit"
                          size="sm"
                          variant="primary"
                          busy={profileBusy === "nickname"}
                          disabled={
                            Boolean(profileBusy) ||
                            !nicknameDraft.trim() ||
                            nicknameDraft.trim() === baseNickname
                          }
                          className="shrink-0"
                        >
                          保存昵称
                        </Button>
                      </div>
                    </form>

                    <form
                      onSubmit={(e) => void handleSaveBioAndStatus(e)}
                      className="space-y-2.5 border-t border-dl-border-hairline pt-3"
                    >
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-dl-text-secondary">
                          当前状态（名片展示）
                        </label>
                        <Input
                          value={statusTextDraft}
                          onChange={(e) =>
                            setStatusTextDraftByUser((prev) => ({
                              ...prev,
                              [currentUser.id]: e.target.value,
                            }))
                          }
                          placeholder="例如：专注开发中 / 会议中 / 休假中"
                          aria-label="当前状态"
                          maxLength={48}
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-dl-text-secondary">
                          个人简介
                        </label>
                        <textarea
                          rows={2}
                          value={bioDraft}
                          onChange={(e) =>
                            setBioDraftByUser((prev) => ({
                              ...prev,
                              [currentUser.id]: e.target.value,
                            }))
                          }
                          placeholder="介绍一下自己，点击你头像的成员将看到这段简介…"
                          aria-label="个人简介"
                          maxLength={200}
                          className="w-full resize-none rounded-xl border border-dl-border-hairline bg-dl-surface-subtle/40 px-3 py-2 text-xs text-dl-text-primary placeholder:text-dl-text-tertiary focus:border-dl-lane-shared focus:outline-none"
                        />
                      </div>
                      <div className="flex justify-end">
                        <Button
                          type="submit"
                          size="sm"
                          variant="secondary"
                          busy={profileBusy === "bio"}
                          disabled={
                            profileBusy !== "" ||
                            (bioDraft.trim() === (currentUser.bio || "") &&
                              statusTextDraft.trim() === (currentUser.statusText || ""))
                          }
                        >
                          保存简介与状态
                        </Button>
                      </div>
                    </form>

                    {profileError && <div className="text-xs text-dl-danger">{profileError}</div>}
                    {profileFeedback && !profileError && (
                      <div className="text-xs text-dl-success">{profileFeedback}</div>
                    )}
                  </div>

                  <WorkspaceEmailSettings key={sessionEpoch} epoch={sessionEpoch} preview={isPreviewMode} />

                  {canManageInvites && (
                    <div className="rounded-2xl border border-dl-border-hairline p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-sm font-semibold text-dl-text-primary">
                          空间成员邀请码
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          <Button
                            size="sm"
                            variant="ghost"
                            className="gap-1.5 shrink-0"
                            onClick={() => {
                              closeSettings();
                              openAdminConsole("invites");
                            }}
                          >
                            <SlidersHorizontal className="size-3.5" strokeWidth={1.9} />
                            打开空间治理台
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            busy={creatingInvite}
                            className="gap-1.5 shrink-0"
                            onClick={() => void handleCreateInvite()}
                          >
                            <Plus className="size-3.5" strokeWidth={2} />
                            生成邀请码
                          </Button>
                        </div>
                      </div>

                      {inviteError && (
                        <div className="text-xs text-dl-danger">{inviteError}</div>
                      )}

                      {generatedInviteCode && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-dl-surface-subtle p-2.5">
                          <code
                            data-testid="generated-invite-code"
                            className="text-xs font-mono font-semibold text-dl-text-primary select-all break-all"
                          >
                            {generatedInviteCode}
                          </code>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 gap-1 shrink-0 text-xs"
                            onClick={() => {
                              const url = `${window.location.origin}/?invite=${encodeURIComponent(generatedInviteCode)}`;
                              void navigator.clipboard?.writeText(url);
                              setCopiedInvite(true);
                              setTimeout(() => setCopiedInvite(false), 1800);
                            }}
                          >
                            {copiedInvite ? (
                              <>
                                <Check className="size-3.5 text-dl-success" strokeWidth={2} />
                                已复制邀请链接
                              </>
                            ) : (
                              <>
                                <Copy className="size-3.5" strokeWidth={1.8} />
                                复制邀请链接
                              </>
                            )}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}

                  <PrivateRoomAction action="logout">
                    <Button variant="danger" size="sm">退出登录</Button>
                  </PrivateRoomAction>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="rounded-2xl border border-dl-border-hairline p-4 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-dl-lane-direct/15 text-dl-lane-direct">
                        <ShieldCheck className="size-4" strokeWidth={1.9} />
                      </span>
                      <div>
                        <div className="text-sm font-semibold text-dl-text-primary">
                          免登录访客
                        </div>
                        <div className="text-xs text-dl-text-tertiary">
                          未绑定共享空间账号
                        </div>
                      </div>
                    </div>
                    <Button
                      variant="primary"
                      size="sm"
                      className="gap-1.5"
                      onClick={() => {
                        closeSettings();
                        setActiveLane("workspace");
                      }}
                    >
                      <Building2 className="size-3.5" strokeWidth={1.85} />
                      前往登录共享空间
                    </Button>
                  </div>
                </div>
              ))}

            {settingsOpen && isAuthenticated && settingsTab === "devices" && (
              <DeviceSettings preview={isPreviewMode} />
            )}

            {isAuthenticated && settingsTab === "qr" && <AndroidLoginGuide />}

            {isAuthenticated && settingsTab === "emotes" && <EmoteStudioPanel />}

            {isAuthenticated && settingsTab === "bots" && <BotSettingsPanel />}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
