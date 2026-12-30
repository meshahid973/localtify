import { memo, useMemo } from "react";
import type { Song } from "../library/song.types";
import PlaylistCoverCollage from "../playlists/components/PlaylistCoverCollage";
import { pickPlaylistCollageSongs } from "../playlists/playlistCollage";

/** Mix covers follow the playlist collage rule: four distinct album covers, or
 * the single most common one when fewer exist. Members with real artwork are
 * preferred over pixel-art fallbacks. */
export const MixCoverArtwork = memo(function MixCoverArtwork({ songs, className = "", albumIds }: {
  songs: readonly Song[]; className?: string; albumIds?: ReadonlyMap<string, string>;
}) {
  const tiles = useMemo(() => pickPlaylistCollageSongs(songs, albumIds, true), [songs, albumIds]);
  return <PlaylistCoverCollage songs={tiles} className={["playlistCoverCollage", className].filter(Boolean).join(" ")} />;
});
