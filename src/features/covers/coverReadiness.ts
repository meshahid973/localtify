export type ReadyCover = {
  songId: string;
  src: string;
  instant: boolean;
};

export function coverPresentation(loaded: ReadyCover | null, songId: string, src: string, failed: Record<string, boolean>) {
  const visible = loaded?.songId === songId && !failed[loaded.src] ? loaded : null;
  const imageReady = Boolean(src && visible?.src === src);
  const previousSrc = src && !imageReady ? visible?.src || "" : "";
  return {imageReady, previousSrc, showsArt: imageReady || Boolean(previousSrc), instant: imageReady && Boolean(visible?.instant)};
}

export function confirmCoverReady(previous: ReadyCover | null, songId: string, src: string, failed: Record<string, boolean>): ReadyCover {
  if (previous?.songId === songId && previous.src === src) return previous;
  const {previousSrc} = coverPresentation(previous, songId, src, failed);
  return {songId, src, instant: Boolean(previousSrc)};
}

type DecodableImage = Pick<HTMLImageElement, "complete" | "naturalWidth"> & Partial<Pick<HTMLImageElement, "decode">>;

export async function decodeCurrentCover(image: DecodableImage, isCurrent: () => boolean) {
  if (!isCurrent()) return "stale";
  try {
    if (!image.complete || image.naturalWidth <= 0) return "failed";
    await image.decode?.();
    return !isCurrent() ? "stale" : image.naturalWidth > 0 ? "ready" : "failed";
  } catch {
    return isCurrent() ? "failed" : "stale";
  }
}
