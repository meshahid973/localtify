import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { Song } from "../library/song.types";
import { getRendererSafeImageUrl } from "./cover.ambient";
import { nextPixelArtForSong, pixelArtForSong } from "./cover.runtime";
import { runtimePixelArtImageUrl } from "./pixelArt";
import { prettyTitle } from "../search/search.utils";
import { toCssUrl } from "../../shared/utils/format";
import { confirmCoverReady, coverPresentation, decodeCurrentCover, type ReadyCover } from "./coverReadiness";
import { observeArtwork, retainThumbnail, useCompletedThumbnail, type ThumbnailSize } from "./thumbnailResource";

export type CoverImagePriority = "auto" | "high" | "low";
export function getCardCoverUrl(song?: Song | null) {
  return getRendererSafeImageUrl(song?.coverThumbUrl || song?.coverThumbnailUrl || song?.thumbnailUrl || song?.coverUrl || song?.coverPath || "");
}

export function getFullCoverUrl(song?: Song | null) {
  return getRendererSafeImageUrl(song?.coverFullUrl || song?.coverUrl || song?.coverPath || "");
}

export function getCardCoverCssUrl(song?: Song | null) {
  const coverUrl = getCardCoverUrl(song);
  if (!coverUrl) return "none";
  return `url("${coverUrl.replace(/["\\]/g, "\\$&")}")`;
}

type CoverProps = { song: Song | null; className: string; priority?: CoverImagePriority; preferThumbnail?: boolean; fallbackMode?: "illustration" | "monogram" };

export const Cover = memo(function Cover(props: CoverProps) {
  return <SongCover key={props.song?.id || ""} {...props} />;
});

function SongCover({ song, className, priority = "auto", preferThumbnail = false, fallbackMode = "illustration" }: CoverProps) {
  const [failedSources, setFailedSources] = useState<Record<string, boolean>>({});
  const [loaded, setLoaded] = useState<ReadyCover | null>(null);
  const decoding = useRef(new WeakSet<HTMLImageElement>());
  const isImmediateCover = priority === "high" || (priority === "auto" && /\b(heroArt|smallArt)\b/.test(className));
  const coverLoadingMode = isImmediateCover ? "eager" : "lazy";
  const coverFetchPriority = isImmediateCover ? "high" : "low";
  const useFullCover = isImmediateCover && !preferThumbnail;
  const [viewport, setViewport] = useState<{near: boolean; size: ThumbnailSize}>({near: false, size: 256});
  const coverIntrinsicSize = useFullCover ? 512 : viewport.size;

  const directCover = useFullCover ? getFullCoverUrl(song) : getCardCoverUrl(song);
  const savedCover = String(song?.coverPath || "").trim();
  const savedCoverSrc = getRendererSafeImageUrl(savedCover);
  // A broken thumbnail must fall back to the actual original, not a placeholder.
  const sourceCandidates = [directCover, getFullCoverUrl(song), savedCoverSrc];
  const fullSource = getFullCoverUrl(song);
  const completedThumbnail = useCompletedThumbnail(useFullCover ? "" : fullSource, viewport.size);
  const anchor = useRef<HTMLDivElement>(null);
  const thumbnailSource = completedThumbnail || (viewport.size === 256 && directCover !== fullSource ? directCover : "");
  const thumbnailFailed = Boolean(thumbnailSource && failedSources[thumbnailSource]);
  const songId = song?.id;
  useEffect(() => {
    if (!anchor.current || useFullCover || !window.localitfy?.requestCoverThumbnail) return;
    return observeArtwork(anchor.current, (near, size) => {
      setViewport(previous => previous.near === near && previous.size === size ? previous : {near, size});
    });
  }, [useFullCover]);
  useEffect(() => {
    if (useFullCover || !viewport.near || !songId || !fullSource || (thumbnailSource && !thumbnailFailed)) return;
    return retainThumbnail(songId, fullSource, viewport.size, thumbnailFailed ? thumbnailSource : undefined);
  }, [useFullCover, viewport, songId, fullSource, thumbnailSource, thumbnailFailed]);
  if (completedThumbnail) sourceCandidates.unshift(completedThumbnail);
  let coverSrc = sourceCandidates.find(source => source && !failedSources[source]) || "";
  // Most tracks have real art; avoid hashing metadata and resolving fallback
  // assets unless the real cover is unavailable.
  if (!coverSrc && song && fallbackMode === "illustration") {
    const fallbackSrc = runtimePixelArtImageUrl(pixelArtForSong(song));
    if (fallbackSrc && !failedSources[fallbackSrc]) coverSrc = fallbackSrc;
    else {
      const backup = runtimePixelArtImageUrl(nextPixelArtForSong(song));
      if (backup && !failedSources[backup]) coverSrc = backup;
    }
  }
  const hasCover = Boolean(coverSrc);
  const owner = songId || "";
  const {imageReady, previousSrc, showsArt, instant} = coverPresentation(loaded, owner, coverSrc, failedSources);
  const imageRef = useRef<HTMLImageElement>(null);
  function failCover() {
    setLoaded(previous => previous?.src === coverSrc ? null : previous);
    setFailedSources(previous => ({...previous, [coverSrc]: true}));
  }
  function prepareCover(image: HTMLImageElement) {
    if (decoding.current.has(image)) return;
    const isCurrent = () => imageRef.current === image && image.getAttribute("src") === coverSrc;
    if (!isCurrent()) return;
    decoding.current.add(image);
    void decodeCurrentCover(image, isCurrent).then(result => {
      decoding.current.delete(image);
      if (!isCurrent()) return;
      if (result === "ready") setLoaded(previous => confirmCoverReady(previous, owner, coverSrc, failedSources));
      if (result === "failed") failCover();
    });
  }
  useLayoutEffect(() => {
    if (!coverSrc && loaded) setLoaded(null);
    const image = imageRef.current;
    if (!imageReady && image?.complete && image.naturalWidth > 0) prepareCover(image);
  }, [coverSrc, imageReady, loaded]);
  const fallback = song ? prettyTitle(song.title, 1).slice(0, 1) || "?" : "?";
  const ambientSrc = previousSrc || coverSrc;
  const style = ambientSrc ? ({ "--cover-art-url": toCssUrl(ambientSrc), "--cover-url": toCssUrl(ambientSrc) } as CSSProperties) : undefined;

  useEffect(() => {
    setFailedSources(previous => Object.keys(previous).length ? {} : previous);
  }, [song?.id, song?.coverFullUrl, song?.coverUrl, song?.coverThumbUrl, song?.coverThumbnailUrl, song?.thumbnailUrl, song?.coverPath]);

  return (
    <div
      ref={anchor}
      className={`coverAura ${className} ${hasCover ? "hasCover" : "noCover"} ${showsArt ? "coverReady" : "coverLoading"}`}
      style={style}
      data-cover-title={song?.title ?? "localtify"}
    >
      <span className="coverPlaceholder" aria-hidden="true">
        {fallback}
      </span>

      {/* One keyed list so React keeps the already-decoded <img> node when a newer source is layered on top. */}
      {[
        previousSrc ? (
          <img key={previousSrc} className={`coverImage isLoaded ${loaded?.instant ? "coverImageInstant" : ""}`} src={previousSrc} alt="" aria-hidden="true"
            width={coverIntrinsicSize} height={coverIntrinsicSize} draggable={false} decoding="async" referrerPolicy="no-referrer" />
        ) : null,
        hasCover ? (
        <img
          key={coverSrc}
          ref={imageRef}
          className={`coverImage ${imageReady ? "isLoaded" : ""} ${instant ? "coverImageInstant" : ""}`}
          src={coverSrc}
          alt=""
          width={coverIntrinsicSize}
          height={coverIntrinsicSize}
          draggable={false}
          loading={coverLoadingMode}
          decoding="async"
          fetchPriority={coverFetchPriority}
          referrerPolicy="no-referrer"
          onLoad={event => prepareCover(event.currentTarget)}
          onError={event => {
            if (imageRef.current === event.currentTarget) failCover();
          }}
        />
        ) : null
      ]}
    </div>
  );
}
