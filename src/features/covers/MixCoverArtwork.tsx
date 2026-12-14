import { memo, useMemo } from "react";
import type { Song } from "../library/song.types";
import PlaylistCoverCollage from "../playlists/components/PlaylistCoverCollage";
import { pickPlaylistCollageSongs } from "../playlists/playlistCollage";

const hasArtwork = (song: Song) => Boolean(song.coverThumbUrl || song.coverThumbnailUrl || song.thumbnailUrl || song.coverUrl || song.coverPath || song.coverFullUrl);

/** Mix covers follow the playlist collage rule: four distinct album covers, or
 * the single most common one when fewer exist. Members with real artwork are
 * preferred over pixel-art fallbacks. */
export const MixCoverArtwork = memo(function MixCoverArtwork({ songs, className = "" }: {
  songs: readonly Song[]; className?: string;
}) {
  const tiles = useMemo(() => {
    const withArtwork = songs.filter(hasArtwork);
    return pickPlaylistCollageSongs(withArtwork.length ? withArtwork : songs);
  }, [songs]);
  return <PlaylistCoverCollage songs={tiles} className={["playlistCoverCollage", className].filter(Boolean).join(" ")} />;
});
