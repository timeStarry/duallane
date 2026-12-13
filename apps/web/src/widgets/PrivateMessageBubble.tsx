import { memo } from "react";
import { AlertCircle, Check, CheckCheck, Clock, Download, FileText } from "lucide-react";
import { isSingleImageEmoteText, renderMessageParts } from "@/emotes";
import { useLaneStore } from "@/entities/lane/store";
import { renderChatMarkdown } from "@/shared/lib/chat-markdown";
import { cn } from "@/shared/lib/cn";
import { formatAttachmentSize, triggerBrowserDownload } from "@/shared/lib/download";
import { safeInlineImageMime, type P2PChatMessage, type P2PDeliveryStatus } from "@/shared/lib/p2p-lane";
import { Button, IconButton } from "@/shared/ui";

const receipts: Record<P2PDeliveryStatus, string> = {
  queued: "等待对端加入",
  sending: "加密发送中",
  sent: "已发出",
  delivered: "对端已收",
  failed: "未送达",
};

function DeliveryReceipt({ status, overlay }: { status: P2PDeliveryStatus; overlay: boolean }) {
  const Icon = status === "delivered" ? CheckCheck
    : status === "sent" ? Check
    : status === "failed" ? AlertCircle : Clock;
  return (
    <span className="inline-flex items-center gap-0.5 font-medium">
      <Icon
        aria-hidden="true"
        className={cn(status === "delivered" ? "size-3.5" : "size-3", overlay && status === "failed" && "text-red-300")}
        strokeWidth={status === "delivered" ? 2.1 : 2}
      />
      <span className={overlay ? "sr-only" : undefined}>{receipts[status]}</span>
    </span>
  );
}

// The room store replaces individual messages on receipt updates. Keep older
// Markdown, image controls and timestamps out of the composer keystroke path.
export const PrivateMessageBubble = memo(function PrivateMessageBubble({
  message,
  highlighted,
}: {
  message: P2PChatMessage;
  highlighted: boolean;
}) {
  const openLightbox = useLaneStore((state) => state.openLightbox);
  const { id, text, attachment, isOwn, createdAt, deliveryStatus } = message;
  const inlineImage = Boolean(attachment && safeInlineImageMime(attachment.mimeType));
  const imageOnly = !text && inlineImage;
  const jumbo = !attachment && isSingleImageEmoteText(text);
  const metadata = (
    <div className={cn(
      "flex items-center tabular-nums",
      imageOnly
        ? "pointer-events-none absolute right-2 bottom-2 gap-1 rounded-full bg-black/55 px-2 py-0.5 text-[11px] font-medium text-white backdrop-blur-md"
        : "mt-1 justify-end gap-1.5 text-[10px]",
      !imageOnly && (isOwn && !jumbo ? "opacity-90" : "text-dl-text-tertiary")
    )}>
      <time dateTime={createdAt}>
        {new Date(createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
      </time>
      {isOwn && <DeliveryReceipt status={deliveryStatus} overlay={imageOnly} />}
    </div>
  );

  return (
    <div
      data-direct-message-id={id}
      className={cn(
        "flex flex-col",
        isOwn ? "items-end" : "items-start",
        highlighted && "rounded-entity bg-direct-soft ring-2 ring-direct"
      )}
    >
      {!isOwn && (
        <span className="mb-1 px-1 text-[11px] font-semibold text-dl-text-secondary">
          {message.senderName}
        </span>
      )}
      <div
        data-p2p-message-id={id}
        data-delivery-status={deliveryStatus}
        data-frameless-image={imageOnly ? "true" : undefined}
        className={cn(
          "max-w-[min(74%,680px)] max-compact:max-w-[88%] min-w-0 overflow-hidden text-[14px] leading-relaxed [overflow-wrap:anywhere] break-words",
          jumbo ? "p-0.5 text-dl-text-primary"
            : imageOnly ? "p-0 text-dl-text-primary"
            : cn(
              "rounded-[18px] px-3.5 py-2 shadow-2xs",
              isOwn
                ? "rounded-br-[6px] bg-dl-lane-direct text-dl-on-direct"
                : "rounded-bl-[6px] bg-surface border border-dl-border-hairline text-dl-text-primary"
            )
        )}
      >
        {text && (
          <div className={cn("whitespace-pre-wrap break-words", jumbo && "dl-jumbo-sticker p-1")}>
            {jumbo ? renderMessageParts(text) : renderChatMarkdown(text, "p2p", `p2p_${id}`)}
          </div>
        )}
        {attachment && (inlineImage ? (
          <div className={cn("relative inline-block max-w-full overflow-hidden rounded-2xl ring-1 ring-black/8 dark:ring-white/10 shadow-xs", text && "mt-2")}>
            <Button
              type="button"
              variant="ghost"
              className="h-auto w-full overflow-hidden rounded-2xl p-0"
              aria-label={`预览图片 ${attachment.fileName}`}
              onClick={() => openLightbox([{
                id,
                url: attachment.blobUrl,
                downloadUrl: attachment.blobUrl,
                fileName: attachment.fileName,
                mimeType: attachment.mimeType,
                byteSize: attachment.byteSize,
              }], 0)}
            >
              <img
                src={attachment.blobUrl}
                alt={attachment.fileName}
                className="max-h-64 max-w-full rounded-2xl object-contain"
              />
            </Button>
            {imageOnly && metadata}
          </div>
        ) : (
          <div className={cn(
            "flex items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 text-xs",
            text && "mt-2",
            isOwn ? "border-current/25 bg-black/10 text-dl-on-direct"
              : "border-dl-border-hairline bg-dl-surface-subtle/65 text-dl-text-primary"
          )}>
            <div className="flex min-w-0 items-center gap-2">
              <FileText className="size-4 shrink-0 opacity-85" strokeWidth={1.8} />
              <div className="min-w-0">
                <div className="max-w-[160px] truncate font-medium">{attachment.fileName}</div>
                <div className="text-[10px] opacity-80">{formatAttachmentSize(attachment.byteSize)}</div>
              </div>
            </div>
            <IconButton
              type="button"
              size="sm"
              variant="ghost"
              className={cn(
                "size-7 shrink-0 rounded-lg max-compact:size-11",
                isOwn && "text-dl-on-direct hover:bg-black/15"
              )}
              label={`下载 ${attachment.fileName}`}
              onClick={() => triggerBrowserDownload(attachment.blobUrl, attachment.fileName)}
            >
              <Download className="size-3.5" strokeWidth={2} />
            </IconButton>
          </div>
        ))}
        {!imageOnly && metadata}
      </div>
    </div>
  );
});
