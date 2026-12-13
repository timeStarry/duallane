import { useEffect, useRef, useState } from "react";
import { useWorkspaceStore, type V1MessageAttachment } from "@/entities/workspace/store";
import { apiV1, ApiClientError } from "@/shared/lib/api-v1";
import { isPreviewableImageMimeType } from "@/workspace-image-files";

interface PendingUpload {
  attachments: V1MessageAttachment[];
  inProgress: number;
  error?: string;
}

const empty: PendingUpload = { attachments: [], inProgress: 0 };

export function useWorkspaceUploads(activeConversationId: string | null, sessionEpoch: number) {
  const [uploads, setUploads] = useState<Record<string, PendingUpload>>({});
  const controllers = useRef(new Map<AbortController, string>());
  const previewUrls = useRef(new Set<string>());
  const current = (activeConversationId && uploads[activeConversationId]) || empty;

  useEffect(() => {
    const requests = controllers.current;
    const urls = previewUrls.current;
    const unsubscribe = useWorkspaceStore.subscribe((state, previous) => {
      if (state.sessionEpoch === sessionEpoch && state.conversations === previous.conversations) return;
      for (const [controller, id] of requests) {
        if (state.sessionEpoch !== sessionEpoch || !state.conversations[id]) controller.abort();
      }
    });
    return () => {
      unsubscribe();
      for (const controller of requests.keys()) controller.abort();
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, [sessionEpoch]);

  const update = (id: string, modify: (upload: PendingUpload) => PendingUpload) => {
    setUploads((prev) => ({ ...prev, [id]: modify(prev[id] || empty) }));
  };

  const uploadWorkspaceFiles = async (id: string, files: File[]) => {
    const state = useWorkspaceStore.getState();
    if (!files.length || state.sessionEpoch !== sessionEpoch || !state.conversations[id]) return false;
    const controller = new AbortController();
    const { signal } = controller;
    controllers.current.set(controller, id);
    update(id, (prev) => ({ ...prev, inProgress: prev.inProgress + 1, error: undefined }));
    let failed = 0;
    let reason = "";
    try {
      for (const file of files) {
        if (signal.aborted) return false;
        try {
          let attachment: V1MessageAttachment;
          if (state.isPreviewMode) {
            const safeType = isPreviewableImageMimeType(file.type) ? file.type : "application/octet-stream";
            const url = URL.createObjectURL(file.slice(0, file.size, safeType));
            previewUrls.current.add(url);
            attachment = {
              id: `local-att-${crypto.randomUUID()}`,
              fileName: file.name,
              mimeType: file.type || "application/octet-stream",
              byteSize: file.size,
              url,
              downloadUrl: url,
            };
          } else {
            const uploaded = await apiV1.uploadWorkspaceFile(id, file, signal);
            if (signal.aborted) return false;
            if (typeof uploaded.usedToday === "number") {
              useWorkspaceStore.setState({ quotaUsedBytes: uploaded.usedToday });
            }
            attachment = uploaded;
          }
          update(id, (prev) => ({ ...prev, attachments: [...prev.attachments, attachment] }));
        } catch (error) {
          if (signal.aborted) return false;
          failed++;
          reason = error instanceof Error ? error.message : "文件上传失败，请稍后重试";
          if (error instanceof ApiClientError && error.status === 401) return false;
        }
      }
      return failed === 0;
    } finally {
      controllers.current.delete(controller);
      update(id, (prev) => ({
        ...prev,
        inProgress: prev.inProgress - 1,
        error: failed && !signal.aborted ? `${failed} 个文件未上传。 ${reason}` : prev.error,
      }));
    }
  };

  const removePendingAttachment = (id: string, attachment: V1MessageAttachment) => {
    if (previewUrls.current.delete(attachment.url)) URL.revokeObjectURL(attachment.url);
    update(id, (prev) => ({
      ...prev, attachments: prev.attachments.filter((item) => item.id !== attachment.id),
    }));
  };

  return {
    pendingAttachments: current.attachments,
    workspaceUploadError: current.error,
    uploadingWorkspaceFile: current.inProgress > 0,
    uploadWorkspaceFiles,
    removePendingAttachment,
    clearPendingAttachments: (id: string) => update(id, () => empty),
  };
}
