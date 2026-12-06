import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { Song } from "../library/song.types";
import { getRendererSafeImageUrl } from "./cover.ambient";
import { nextPixelArtForSong, pixelArtForSong } from "./cover.runtime";
import { runtimePixelArtImageUrl } from "./pixelArt";
import { prettyTitle } from "../search/search.utils";
import { toCssUrl } from "../../shared/utils/format";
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

/** Matches the cover fade-in (.coverAura > img opacity transition in App.css). */
const FADE_MS = 220;

export const Cover = memo(function Cover({ song, className, priority = "auto", preferThumbnail = false, fallbackMode = "illustration" }: { song: Song | null; className: string; priority?: CoverImagePriority; preferThumbnail?: boolean; fallbackMode?: "illustration" | "monogram" }) {
  const [failedSources, setFailedSources] = useState<Record<string, boolean>>({});
  // Readiness is tied to the URL that actually loaded. A song update that keeps the same URL must not
  // hide the image again: the mounted <img> would never fire another load event.
  const [loadedSrc, setLoadedSrc] = useState("");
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
  const imageReady = hasCover && loadedSrc === coverSrc;
  // Which song the last loaded image belongs to, so a recycled row never shows another song's art.
  const loadedFor = useRef({ src: "", songId: "", at: 0 });
  if (loadedSrc && loadedFor.current.src !== loadedSrc) loadedFor.current = { src: loadedSrc, songId: songId || "", at: performance.now() };
  // When a visible cover switches source (for example the sized thumbnail arriving after launch),
  // keep the old image up until the new one has loaded instead of blanking to the placeholder.
  const previousSrc = hasCover && !imageReady && loadedSrc && loadedFor.current.songId === (songId || "") && !failedSources[loadedSrc] ? loadedSrc : "";
  const showsArt = imageReady || Boolean(previousSrc);
  // A source layered over art that had finished fading in skips its own fade when it loads; over art
  // still fading in (FADE_MS), the normal fade looks smoother than a pop.
  const instantSrc = useRef("");
  if (previousSrc && instantSrc.current !== coverSrc && performance.now() - loadedFor.current.at > FADE_MS) instantSrc.current = coverSrc;
  const imageRef = useRef<HTMLImageElement>(null);
  // A memory/disk-cached image may already be complete before its load handler.
  useLayoutEffect(() => {
    const image = imageRef.current;
    if (image?.complete && image.naturalWidth > 0) setLoadedSrc(coverSrc);
  }, [coverSrc]);
  const fallback = song ? prettyTitle(song.title, 1).slice(0, 1) || "?" : "?";
  const style = hasCover ? ({ "--cover-art-url": toCssUrl(coverSrc), "--cover-url": toCssUrl(coverSrc) } as CSSProperties) : undefined;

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
          <img key={previousSrc} className="coverImage isLoaded" src={previousSrc} alt="" aria-hidden="true"
            width={coverIntrinsicSize} height={coverIntrinsicSize} draggable={false} decoding="async" referrerPolicy="no-referrer" />
        ) : null,
        hasCover ? (
        <img
          key={coverSrc}
          ref={imageRef}
          className={`coverImage ${imageReady ? "isLoaded" : ""} ${instantSrc.current === coverSrc ? "coverImageInstant" : ""}`}
          src={coverSrc}
          alt=""
          width={coverIntrinsicSize}
          height={coverIntrinsicSize}
          draggable={false}
          loading={coverLoadingMode}
          decoding="async"
          fetchPriority={coverFetchPriority}
          referrerPolicy="no-referrer"
          onLoad={() => setLoadedSrc(coverSrc)}
          onError={() => setFailedSources((old) => ({ ...old, [coverSrc]: true }))}
        />
        ) : null
      ]}
    </div>
  );
});
