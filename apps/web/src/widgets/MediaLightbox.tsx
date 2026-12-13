import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { ChevronLeft, ChevronRight, Download, Heart, Loader2, Minus, Plus, RefreshCw, X } from "lucide-react";
import { isStickerImageMimeType } from "@/workspace-image-files";
import { useEmoteStore } from "@/entities/emote/store";
import { useLaneStore, type LightboxItem } from "@/entities/lane/store";
import { useWorkspaceStore } from "@/entities/workspace/store";
import { cn } from "@/shared/lib/cn";
import { triggerBrowserDownload } from "@/shared/lib/download";
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, IconButton } from "@/shared/ui";
import { locateWorkspaceSource } from "./workspace-source";

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const STEP = 0.25;
const PAN_STEP = 48;
type LoadState = "loading" | "ready" | "error";
type Point = { x: number; y: number };
type PanBy = (delta: Point) => void;
const center: Point = { x: 0, y: 0 };
const panKeys: Partial<Record<string, Point>> = {
  ArrowLeft: { x: -PAN_STEP, y: 0 },
  ArrowRight: { x: PAN_STEP, y: 0 },
  ArrowUp: { x: 0, y: -PAN_STEP },
  ArrowDown: { x: 0, y: PAN_STEP },
};

function bounded(offset: number, image: number, frame: number) {
  const edge = Math.max(0, (image - frame) / 2);
  return Math.max(-edge, Math.min(edge, offset));
}

function ImageStage({ item, zoom, phase, setPhase, changeZoom, panBy }: {
  item: LightboxItem;
  zoom: number;
  phase: LoadState;
  setPhase: (value: LoadState) => void;
  changeZoom: (delta: number) => void;
  panBy: Ref<PanBy>;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const photo = useRef<HTMLImageElement>(null);
  const drag = useRef<(Point & { id: number }) | null>(null);
  const [pan, setPan] = useState(center);
  const [dragging, setDragging] = useState(false);
  const ready = phase === "ready";
  const boundedPan = useCallback(({ x, y }: Point) => {
    const img = photo.current;
    const area = frame.current;
    if (!img || !area || zoom <= 1) return center;
    const next = {
      x: bounded(x, img.clientWidth * zoom, area.clientWidth),
      y: bounded(y, img.clientHeight * zoom, area.clientHeight),
    };
    return next.x || next.y ? next : center;
  }, [zoom]);

  useImperativeHandle(panBy, () => ({ x, y }) => {
    if (!ready || zoom <= 1) return;
    setPan((offset) => boundedPan({ x: offset.x + x, y: offset.y + y }));
  }, [boundedPan, ready, zoom]);

  useEffect(() => {
    const area = frame.current;
    if (!area || !ready) return;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || !event.deltaY) return;
      event.preventDefault();
      changeZoom(event.deltaY < 0 ? STEP : -STEP);
    };
    area.addEventListener("wheel", wheel, { passive: false });
    return () => area.removeEventListener("wheel", wheel);
  }, [ready, changeZoom]);

  useEffect(() => {
    const area = frame.current;
    if (!area || !ready) return;
    const observer = new ResizeObserver(() => setPan(boundedPan));
    observer.observe(area);
    return () => observer.disconnect();
  }, [ready, boundedPan]);

  return (
    <div ref={frame} data-testid="lightbox-viewport"
      className={cn(
        "relative flex min-h-28 flex-1 select-none items-center justify-center overflow-hidden bg-dl-surface-subtle",
        ready && (zoom > 1 ? dragging ? "touch-none cursor-grabbing" : "touch-none cursor-grab" : "cursor-zoom-in"),
      )}
      onDoubleClick={() => { if (ready) changeZoom(zoom === 1 ? 1 : 0); }}
      onPointerDown={(event) => {
        if (!ready || zoom <= 1 || event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX - pan.x, y: event.clientY - pan.y };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.id !== event.pointerId || zoom <= 1) return;
        setPan(boundedPan({ x: event.clientX - start.x, y: event.clientY - start.y }));
      }}
      onLostPointerCapture={() => {
        drag.current = null;
        setDragging(false);
      }}
    >
      {phase === "error" ? (
        <div role="status" className="flex flex-col items-center gap-2 text-sm text-dl-text-secondary">
          <span>图片加载失败</span>
          <Button size="sm" className="h-11" onClick={() => setPhase("loading")}>
            <RefreshCw className="size-4" />重新加载
          </Button>
        </div>
      ) : (
        <>
          {!ready && (
            <span role="status" className="absolute text-dl-text-secondary">
              <Loader2 className="size-6 motion-safe:animate-spin" />
              <span className="sr-only">正在加载图片</span>
            </span>
          )}
          <img ref={photo} src={item.url} alt={item.fileName} draggable={false}
            onLoad={() => setPhase("ready")} onError={() => setPhase("error")}
            className={cn("max-h-full max-w-full object-contain", !ready && "invisible",
              !dragging && "motion-safe:transition-transform motion-safe:duration-150")}
            style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})` }}
          />
        </>
      )}
    </div>
  );
}

export function MediaLightbox() {
  const items = useLaneStore((state) => state.lightboxItems);
  const index = useLaneStore((state) => state.lightboxIndex);
  const close = useLaneStore((state) => state.closeLightbox);
  const select = useLaneStore((state) => state.setLightboxIndex);
  const isPreviewMode = useWorkspaceStore((state) => state.isPreviewMode);
  const item = items[index];
  const opener = useRef<HTMLElement | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const panBy = useRef<PanBy>(null);
  // Keep the toolbar mounted for keyboard focus, but never reuse a previous
  // photo's load state or transform while the next one is decoding.
  const [view, setView] = useState<{ item: LightboxItem; phase: LoadState; zoom: number }>({
    item, phase: "loading", zoom: 1,
  });
  const { phase, zoom } = item === view.item ? view : { phase: "loading" as const, zoom: 1 };
  const ready = phase === "ready";
  const changeZoom = useCallback((delta: number) => {
    setView((old) => {
      if (old.item !== item || old.phase !== "ready") return old;
      const value = delta === 0 ? 1 : Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, old.zoom + delta));
      return value === old.zoom ? old : { ...old, zoom: value };
    });
  }, [item]);
  if (!item) return null;
  const { conversationId, sourceMessageId, threadRootId } = item;
  const goTo = (target: number) => {
    if (!items[target]) return;
    setView({ item: items[target], phase: "loading", zoom: 1 });
    select(target);
  };
  const previous = () => goTo(index - 1);
  const next = () => goTo(index + 1);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent size="lg" showCloseButton={false}
        className="h-[min(700px,calc(100dvh-32px))] max-narrow:h-[calc(100dvh-16px)]"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          closeButton.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          opener.current?.focus({ preventScroll: true });
        }}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
          const delta = event.shiftKey && panKeys[event.key];
          if (delta) {
            panBy.current?.(delta);
          } else {
            switch (event.key) {
              case "ArrowLeft": previous(); break;
              case "ArrowRight": next(); break;
              case "+":
              case "=": changeZoom(STEP); break;
              case "-": changeZoom(-STEP); break;
              case "0": changeZoom(0); break;
              default: return;
            }
          }
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <DialogHeader className="shrink-0 flex-row items-center justify-between gap-2 py-1.5 pr-2 max-narrow:pr-1.5">
          <DialogTitle className="min-w-0 truncate text-[15px] tracking-normal">
            {item.fileName || "图片预览"}
          </DialogTitle>
          <IconButton ref={closeButton} label="关闭弹窗" size="lg" onClick={close}>
            <X className="size-[18px]" />
          </IconButton>
        </DialogHeader>
        <DialogDescription className="sr-only">
          {items.length > 1 && "按左右方向键切换图片。"}按加减键缩放，放大后按 Shift 加方向键平移，按 0 适应窗口。
        </DialogDescription>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <ImageStage key={item.id} item={item} zoom={zoom} phase={phase} changeZoom={changeZoom} panBy={panBy}
            setPhase={(value) => setView({ item, phase: value, zoom: 1 })} />
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-line px-4 py-2 max-compact:flex-col max-compact:px-2 max-compact:py-1.5">
            <div className={cn("flex items-center gap-4 max-compact:w-full max-compact:gap-0",
              items.length > 1 ? "justify-between" : "justify-center")}>
              {items.length > 1 && (
                <div className="flex items-center">
                  <IconButton label="上一张" size="lg" disabled={index === 0} onClick={previous}>
                    <ChevronLeft className="size-5" />
                  </IconButton>
                  <span role="status" className="min-w-10 text-center text-[13px] tabular-nums text-dl-text-secondary">
                    {index + 1} / {items.length}
                  </span>
                  <IconButton label="下一张" size="lg" disabled={index === items.length - 1} onClick={next}>
                    <ChevronRight className="size-5" />
                  </IconButton>
                </div>
              )}
              <div className="flex items-center">
                <IconButton label="缩小图片" size="lg" disabled={!ready || zoom <= MIN_ZOOM}
                  onClick={() => changeZoom(-STEP)}>
                  <Minus className="size-4" />
                </IconButton>
                <Button size="sm" variant="ghost" className="h-11 w-14 px-0 tabular-nums"
                  title="适应窗口" disabled={!ready} onClick={() => changeZoom(0)}>
                  {zoom === 1 ? "适应" : `${Math.round(zoom * 100)}%`}
                </Button>
                <IconButton label="放大图片" size="lg" disabled={!ready || zoom >= MAX_ZOOM}
                  onClick={() => changeZoom(STEP)}>
                  <Plus className="size-4" />
                </IconButton>
              </div>
            </div>
            <div className="flex items-center justify-center gap-2 max-compact:w-full">
              {sourceMessageId && item.id && isStickerImageMimeType(item.mimeType) && (
                <Button size="sm" variant="ghost" className="h-11 min-w-11 gap-1.5 max-compact:px-0"
                  aria-label="收藏为贴纸" title="收藏为贴纸" disabled={!ready}
                  onClick={() => void useEmoteStore.getState().favoriteFromMessage(
                    { messageId: sourceMessageId, attachmentId: item.id }, undefined, isPreviewMode
                  )}>
                  <Heart className="size-4" /><span className="max-compact:sr-only">收藏为贴纸</span>
                </Button>
              )}
              <Button size="sm" className="h-11 gap-1.5 max-narrow:px-2" aria-label="下载文件"
                onClick={() => triggerBrowserDownload(item.downloadUrl || item.url, item.fileName)}>
                <Download className="size-4" />下载
              </Button>
              {conversationId && sourceMessageId && (
                <Button size="sm" variant="primary" className="h-11 max-narrow:px-2"
                  onClick={() => {
                    opener.current = null;
                    close();
                    locateWorkspaceSource(conversationId, sourceMessageId, threadRootId);
                  }}>
                  {threadRootId ? "查看话题" : "在对话中定位"}
                </Button>
              )}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
