import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Check, Compass, Play, Plus, RefreshCw, Search, Settings2, UserX } from "lucide-react";
import { PageHeader } from "../../shared/ui/PageHeader";
import { isAndroidApp, computerName } from "../../app/platform";
import { songArtistCredits } from "../artists/artistCredits";
import type { NotForMeKind } from "../analysis/notForMe";
import type { SpotifyTrack } from "../downloads/download.types";
import type { Settings } from "../settings/settings.types";
import type { CatalogKind, DiscoverResult, DiscoverTrack } from "./discover.types";
import { DiscoverCover, getCachedDiscoverArtwork, isDisplayOnlyCover } from "./DiscoverArtwork";
import { discoverTrace } from "./discoverDiagnostics";
import type { Song } from "../library/song.types";
import { Cover } from "../covers/Cover";
import { buildDiscoverShelves } from "./discoverShelves";
import { ArcDropdownMenu } from "../../shared/ui/ArcDropdownMenu";
import { OpticalButton } from "../../shared/appearance/OpticalButton";
import "./discover.css";


export type DiscoverViewProps = {
  songs: Song[];
  selectLocalSong: (id: string) => void;
  settings: Pick<Settings, "discoverEnabled" | "lastfmApiKey" | "musicbrainzTagging">;
  updateSetting: <K extends keyof Settings>(key: K, value: Settings[K]) => unknown;
  /** Opens Downloads with these songs selected, ready to download. */
  sendToDownloads: (tracks: SpotifyTrack[]) => unknown;
  notForMe?: { toggle: (kind: NotForMeKind, value: string) => unknown };
  openDiscoverSettings: () => void;
};

// Short and stable: downloads use the ID in file names.
function trackId(track: DiscoverTrack) {
  const recording = /^https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})$/.exec(track.url);
  if (recording) return `ytmusic-${recording[1]}`;
  let hash = 2166136261;
  for (const char of `${track.artist}|${track.title}`.toLocaleLowerCase()) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  return `lastfm-${(hash >>> 0).toString(36)}`;
}
const toDownload = (track: DiscoverTrack): SpotifyTrack => {
  const artwork = getCachedDiscoverArtwork(track.title, track.artist);
  const coverUrl = [track.coverUrl, track.fallbackCoverUrl, ...(track.coverAlternatives || []), ...(!track.providerId&&!track.recordingId?[artwork?.coverUrl, artwork?.fallbackCoverUrl, ...(artwork?.coverAlternatives || [])]:[])].find(url => url && !isDisplayOnlyCover(url));
  return { id: trackId(track), title: track.title, artist: track.artist, providerUrl: track.url, albumName: track.album, coverUrl, durationMs: track.durationMs || (!track.providerId && !track.recordingId ? artwork?.durationMs : undefined) };
};
const listNames = (names: string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
const openLink = (url: string) => { if (url) void window.localitfy.openExternal?.(url); };

export default function DiscoverView({ settings, updateSetting, sendToDownloads, notForMe, songs, selectLocalSong, openDiscoverSettings }: DiscoverViewProps) {
  const phone = isAndroidApp();
  const [result, setResult] = useState<DiscoverResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [showAllRecommended, setShowAllRecommended] = useState(false);
  const [catalogKind, setCatalogKind] = useState<CatalogKind>("recording");
  const [catalogTerm, setCatalogTerm] = useState("");
  const deferredTerm = useDeferredValue(catalogTerm);
  const localMatches = useMemo(() => {
    const normalize = (value: string) => value.normalize("NFKC").toLocaleLowerCase().trim();
    const query = normalize(deferredTerm);
    if (catalogKind !== "recording" || query.length < 2) return [];
    const results: { song: Song; score: number }[] = [];
    for (const song of songs) {
      if (song.fileExists === false || !song.filePath) continue;
      const title = normalize(song.title || ""), artist = normalize(song.artist || "");
      const score = title === query ? 300 : title.startsWith(query) ? 200 : title.includes(query) ? 130 : (title + " " + artist).includes(query) ? 90 : artist.includes(query) ? 50 : 0;
      if (score) results.push({song, score});
    }
    return results.sort((a,b)=>b.score-a.score || (Number(b.song.playCount)||0)-(Number(a.song.playCount)||0)).slice(0,6).map(entry=>entry.song);
  }, [songs, deferredTerm, catalogKind]);
  const [catalog, setCatalog] = useState<DiscoverResult | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [relatedTitle, setRelatedTitle] = useState("");
  const catalogRequestRef = useRef(0);
  const [picked, setPicked] = useState<Map<string, DiscoverTrack>>(() => new Map());
  const requestVersionRef = useRef(0);

  const load = useCallback(async (refresh = false) => {
    const requestVersion = ++requestVersionRef.current;
    const started=performance.now();
    setLoading(true);
    try {
      const next = await window.localitfy.getDiscoveries({ refresh, progress: !phone });
      if (requestVersion !== requestVersionRef.current) return;
      discoverTrace("recommendation-response",{ms:Math.round(performance.now()-started),state:next.status});
      if(next.status==="ready"&&next.partial){
        // Keep an existing complete shelf visible during refresh; cold opening publishes early.
        setResult(current=>{
          if(current?.status!=="ready"||current.partial)return next;
          // A partial refresh must not reorder the existing shelves twice.
          return current;
        });
        const complete=await window.localitfy.getDiscoveries();
        if(requestVersion===requestVersionRef.current)setResult(current=>complete.status==="error"&&current?.status==="ready"?current:complete);
      }else setResult(current=>next.status==="error"&&current?.status==="ready"?current:next);
    } catch {
      if (requestVersion === requestVersionRef.current) setResult(current=>current?.status==="ready"?current:{ status: "error", error: "Discover failed. Please try again." });
    } finally {
      if (requestVersion === requestVersionRef.current) {setLoading(false);discoverTrace("recommendation-complete",{ms:Math.round(performance.now()-started)});}
    }
  }, [phone]);
  useEffect(() => {
    void load();
    return () => { requestVersionRef.current += 1; };
  }, [load, settings.discoverEnabled, settings.lastfmApiKey]);

  useEffect(() => {
    if (!settings.discoverEnabled) {
      setCatalog(null);
      setCatalogLoading(false);
      setPicked(new Map());
      setRelatedTitle("");
    }
    return () => { catalogRequestRef.current += 1; };
  }, [settings.discoverEnabled]);
  async function searchCatalog() {
    const term = catalogTerm.trim();
    if (!settings.discoverEnabled || term.length < 2 || catalogLoading) return;
    setRelatedTitle("");
    const request = ++catalogRequestRef.current;
    setCatalogLoading(true);
    setCatalog(null);
    try {
      const answer = await window.localitfy.getDiscoveries({ catalog: { kind: catalogKind, term } });
      if (request === catalogRequestRef.current) setCatalog(answer.status === "catalog" || answer.status === "error" ? answer : { status: "error", error: "Public catalog is unavailable. Check the desktop version and Discover settings." });
    } catch {
      if (request === catalogRequestRef.current) setCatalog({ status: "error", error: phone ? "Connect to your " + computerName() + " to search." : "Could not search the public catalog." });
    } finally {
      if (request === catalogRequestRef.current) setCatalogLoading(false);
    }
  }

  async function searchCollectionSongs(id:string,title:string) {
    const isArtist=/^ytmusic:UC[A-Za-z0-9_-]{22}$/.test(id),isAlbum=/^ytmusic:MPREb_[A-Za-z0-9_-]{1,80}$/.test(id);
    if((!isArtist&&!isAlbum)||catalogLoading||!settings.discoverEnabled)return;
    const request=++catalogRequestRef.current;
    setRelatedTitle(title);setCatalogLoading(true);setCatalog(null);
    try{
      const answer=await window.localitfy.getDiscoveries({catalog:{kind:"recording",term:id,...(isArtist?{artistId:id}:{albumId:id})}});
      if(request===catalogRequestRef.current)setCatalog(answer.status==="catalog"||answer.status==="error"?answer:{status:"error",error:"Artist catalog unavailable."});
    }catch{if(request===catalogRequestRef.current)setCatalog({status:"error",error:"Artist catalog unavailable."});}
    finally{if(request===catalogRequestRef.current)setCatalogLoading(false);}
  }
  async function searchRelated(track: DiscoverTrack) {
    const seed = /^https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})$/.exec(track.url)?.[1];
    if (!seed || !settings.discoverEnabled || catalogLoading) return;
    const request = ++catalogRequestRef.current;
    setRelatedTitle(track.title);
    setCatalogLoading(true);
    setCatalog(null);
    try {
      const answer = await window.localitfy.getDiscoveries({ catalog: { kind: "recording", term: seed, radioSeed: seed } });
      if (request === catalogRequestRef.current) setCatalog(answer.status === "catalog" || answer.status === "error" ? answer : { status: "error", error: "Related songs unavailable." });
    } catch {
      if (request === catalogRequestRef.current) setCatalog({ status: "error", error: "Could not find related songs." });
    } finally {
      if (request === catalogRequestRef.current) setCatalogLoading(false);
    }
  }

  const togglePick = (track: DiscoverTrack) => setPicked((current) => {
    const next = new Map(current);
    if (next.has(trackId(track))) next.delete(trackId(track)); else next.set(trackId(track), track);
    return next;
  });
  const sendPicked = () => { sendToDownloads([...picked.values()].map(toDownload)); setPicked(new Map()); };
  const dismissArtist = (name: string) => {
    notForMe?.toggle("artist", name);
    const normalized = name.trim().replace(/\s+/g, " ").toLocaleLowerCase();
    const includesArtist = (track: DiscoverTrack) => songArtistCredits(track).some((credit) => credit.toLocaleLowerCase() === normalized);
    setResult((current) => current?.status === "ready" ? {
      ...current,
      artists: current.artists.filter((artist) => artist.name.trim().replace(/\s+/g, " ").toLocaleLowerCase() !== normalized)
        .map((artist) => ({ ...artist, topTracks: artist.topTracks.filter((track) => !includesArtist(track)) })),
      tracks: current.tracks.filter((track) => !includesArtist(track))
    } : current);
    setPicked((current) => new Map([...current].filter(([, track]) => !includesArtist(track))));
  };

  const needsSetup = !settings.discoverEnabled;
  // Keep provider configuration in Settings, not a giant form inside the music feed.
  const setup = <div className="discoverWelcome">
    <div className="discoverWelcomeIcon"><Compass size={21} aria-hidden="true" /></div>
    <div className="discoverWelcomeCopy">
      <h2>{phone ? "Discover is configured on desktop" : "Discover music"}</h2>
      <p>{phone ? `Configure Discover in Localtify on your ${computerName()}, then sync this phone.`
        : "Enable search and recommendations."}</p>
    </div>
    {!phone ? <div className="discoverWelcomeActions">
      <OpticalButton className="discoverPrimaryAction" type="button" onClick={() => void updateSetting("discoverEnabled", true)}>Enable Discover</OpticalButton>
      <OpticalButton className="discoverSecondaryAction" type="button" onClick={openDiscoverSettings}>Configure providers</OpticalButton>
    </div> : null}
  </div>;

  const ready = settings.discoverEnabled && result?.status === "ready" ? result : null;
  const seedsLine = useMemo(() => {
    if (!ready?.seeds.length) return "";
    const shown = ready.seeds.slice(0, 3);
    const more = ready.seeds.length - shown.length;
    return `Based on ${shown.join(", ")}${more > 0 ? ` and ${more} more artists you play` : ""}.`;
  }, [ready]);

  const pickButton = (track: DiscoverTrack) => {
    if (phone) return null;
    const on = picked.has(trackId(track));
    return <button type="button" className={`discoverPick ${on ? "active" : ""}`} aria-pressed={on} aria-label={`${on ? "Unpick" : "Pick"} ${track.title}`} onClick={() => togglePick(track)}>
      {on ? <Check size={14} /> : <Plus size={14} />}
    </button>;
  };

  const { recommended: recommendedTracks, popular: popularTracks } = useMemo(
    () => buildDiscoverShelves(ready?.artists ?? [], ready?.tracks ?? []), [ready]);
  const duration = (ms?: number) => ms ? Math.floor(ms / 60000) + ":" + String(Math.floor(ms / 1000) % 60).padStart(2, "0") : "";

  return <section className="discoverPage" aria-busy={loading}>
    <PageHeader title="Discover" description={ready && seedsLine ? seedsLine : undefined}>
      {!needsSetup && (ready || result?.status === "error") ? <OpticalButton type="button" className="softButton" disabled={loading} onClick={() => void load(true)}><RefreshCw size={15} /> {loading ? "Finding music…" : "Refresh"}</OpticalButton> : null}
      {!phone && !needsSetup ? <OpticalButton type="button" className="softButton" onClick={openDiscoverSettings} aria-label="Open Discover settings"><Settings2 size={15} /> Settings</OpticalButton> : null}
    </PageHeader>
    {needsSetup ? setup : null}
    {settings.discoverEnabled && result?.status === "needs-key" ? <div className="discoverKeyNotice" role="status">
      <span>Last.fm recommendations are unavailable in this build. Public catalog search still works.</span>
    </div> : null}

    {settings.discoverEnabled ? <section className="discoverCatalog" aria-labelledby="discover-catalog-title">
      <h2 id="discover-catalog-title" className="discoverHeading">Explore music</h2>
      <form className="discoverSearch" onSubmit={event => { event.preventDefault(); void searchCatalog(); }}>
        <ArcDropdownMenu<CatalogKind> ariaLabel="Search category" value={catalogKind} disabled={catalogLoading} items={[{ value: "recording", label: "Songs" }, { value: "artist", label: "Artists" }]} onValueChange={value => { setCatalogKind(value); setCatalog(null); setRelatedTitle(""); }} />
        <input type="search" aria-label="Search public music catalog" placeholder="Search songs and artists" value={catalogTerm} maxLength={160} disabled={catalogLoading} onChange={event => { setCatalogTerm(event.currentTarget.value); setCatalog(null); setRelatedTitle(""); }} />
        <OpticalButton primary className="discoverPrimaryAction" type="submit" disabled={catalogLoading || catalogTerm.trim().length < 2}><Search size={15} /><span>{catalogLoading ? "Searching…" : "Search"}</span></OpticalButton>
      </form>
      {catalogLoading ? <p className="discoverBecause" role="status">Searching…</p> : null}
      {result?.status === "needs-key" && !catalog && !catalogLoading && !catalogTerm.trim()
        ? <p className="discoverCatalogHint"><Search size={16} aria-hidden="true" /> Search above for a song or artist to explore public music.</p>
        : null}
      {!relatedTitle && localMatches.length && deferredTerm === catalogTerm ? <>
        <h3 className="discoverHeading">In your library</h3>
        <ul className="discoverSongList" aria-label="Local search results">
          {localMatches.map(song => <li key={song.id}>
            <Cover song={song} className="discoverCover" preferThumbnail />
            <span className="discoverSongText"><button type="button" className="discoverName" onClick={() => selectLocalSong(song.id)} title={song.title}>{song.title}</button><small>{song.artist}</small></span>
            <button type="button" className="discoverPick" aria-label={"Play " + song.title} onClick={() => selectLocalSong(song.id)}><Play size={16} /></button>
          </li>)}
        </ul>
      </> : null}
      {catalog?.status === "error" ? <p className="discoverCatalogMessage" role="alert">{catalog.error}</p> : null}
      {catalog?.status === "catalog" ? catalog.items.length ? <>
        <div className="discoverSectionHead"><h3 className="discoverHeading">{relatedTitle ? `Related to ${relatedTitle}` : "Top result"}</h3>{catalog.kind === "recording" && /^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}$/.test(catalog.items[0].url) ? <OpticalButton type="button" className="softButton" disabled={catalogLoading} onClick={() => void searchRelated(catalog.items[0])}>Similar songs</OpticalButton> : null}</div>
        {catalog.items.slice(0,1).map(item => <div key={item.id} className="discoverTopResult">
          <DiscoverCover priority title={item.title} artist={item.artist} artwork={item} providerId={/^(?:ytmusic:(?:UC[A-Za-z0-9_-]{22}|[A-Za-z0-9_-]{11})|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(item.id) ? item.id : ""} lookup={!item.id.startsWith("vocadb:")} person={catalog.kind === "artist"} />
          <span className="discoverSongText"><button type="button" className="discoverName" onClick={() => openLink(item.url)} title={item.title}>{item.title}</button><small>{item.subtitle}</small></span>
          {catalog.kind === "recording" ? <>{item.albumId&&/^ytmusic:MPREb_[A-Za-z0-9_-]{1,80}$/.test(item.albumId)?<OpticalButton type="button" className="softButton" disabled={catalogLoading} onClick={()=>void searchCollectionSongs(item.albumId!,item.album||item.title)}>Album</OpticalButton>:null}<span className="discoverDuration">{duration(item.durationMs)}</span>{!item.id.startsWith("vocadb:") ? pickButton(item) : null}</> : /^ytmusic:UC[A-Za-z0-9_-]{22}$/.test(item.id) ? <OpticalButton type="button" className="softButton" disabled={catalogLoading} onClick={()=>void searchCollectionSongs(item.id,item.title)}>Top songs</OpticalButton> : null}
        </div>)}
        {catalog.items.length > 1 ? <h3 className="discoverHeading">{relatedTitle ? "More related songs" : "More matches"}</h3> : null}
        <ul className="discoverSongList" aria-label="Search results">
        {catalog.items.slice(1).map(item => <li key={item.id}>
          <DiscoverCover title={item.title} artist={item.artist} artwork={item} providerId={/^(?:ytmusic:(?:UC[A-Za-z0-9_-]{22}|[A-Za-z0-9_-]{11})|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(item.id) ? item.id : ""} lookup={!item.id.startsWith("vocadb:")} person={catalog.kind === "artist"} />
          <span className="discoverSongText"><button type="button" className="discoverName" onClick={() => openLink(item.url)} title={item.title}>{item.title}</button><small title={item.subtitle}>{item.subtitle}</small></span>
          {catalog.kind === "recording" ? <>{item.albumId&&/^ytmusic:MPREb_[A-Za-z0-9_-]{1,80}$/.test(item.albumId)?<OpticalButton type="button" className="softButton" disabled={catalogLoading} onClick={()=>void searchCollectionSongs(item.albumId!,item.album||item.title)}>Album</OpticalButton>:null}<span className="discoverDuration">{duration(item.durationMs)}</span>{!item.id.startsWith("vocadb:") ? pickButton(item) : null}</> : /^ytmusic:UC[A-Za-z0-9_-]{22}$/.test(item.id) ? <OpticalButton type="button" className="softButton" disabled={catalogLoading} onClick={()=>void searchCollectionSongs(item.id,item.title)}>Top songs</OpticalButton> : null}
        </li>)}
      </ul></> : <p className="discoverCatalogMessage" role="status">No matching catalog results. Try another song title or artist.</p> : null}
    </section> : null}

    {settings.discoverEnabled && loading && !ready ? <p className="discoverNotice" role="status">Finding music…</p> : null}
    {settings.discoverEnabled && result?.status === "error" ? <p className="discoverNotice" role="alert">{result.error} <OpticalButton type="button" className="softButton" onClick={() => void load(true)}>Retry</OpticalButton></p> : null}
    {settings.discoverEnabled && result?.status === "no-taste" ? <p className="discoverNotice">Play or like songs to get recommendations.</p> : null}

    {recommendedTracks.length ? <section className="discoverSection" aria-labelledby="discover-recommended">
      <div className="discoverSectionHead"><h2 id="discover-recommended" className="discoverHeading">Recommended songs</h2>{recommendedTracks.length > 10 ? <button type="button" className="discoverName discoverMore" aria-expanded={showAllRecommended} onClick={() => setShowAllRecommended(value => !value)}>{showAllRecommended ? "Show less" : "See all"}</button> : null}</div>
      <ul className="discoverSongList">
        {(showAllRecommended ? recommendedTracks : recommendedTracks.slice(0, 10)).map((track,index) => <li key={trackId(track)}>
          <DiscoverCover priority={index<4} lookupPriority={0} retryEpoch={ready?.generatedAt ?? 0} title={track.title} artist={track.artist} artwork={track} providerId={track.providerId} lookup />
          <span className="discoverSongText"><button type="button" className="discoverName" onClick={() => openLink(track.url)} title={track.title}>{track.title}</button><small>{track.artist}</small></span>
          {pickButton(track)}
        </li>)}
      </ul>
    </section> : null}

    {popularTracks.length ? <section className="discoverSection" aria-labelledby="discover-popular">
      <h2 id="discover-popular" className="discoverHeading">Popular songs</h2>
      <ul className="discoverShelf" tabIndex={0} aria-label="Popular songs">
        {popularTracks.map(track => <li key={trackId(track)}>
          <div className="discoverShelfArt">
            <button type="button" className="discoverArtLink" onClick={() => openLink(track.url)} aria-label={`Open ${track.title}`}>
              <DiscoverCover lookupPriority={1} retryEpoch={ready?.generatedAt ?? 0} title={track.title} artist={track.artist} artwork={track} providerId={track.providerId} lookup />
            </button>
            <div className="discoverShelfActions">{pickButton(track)}</div>
          </div>
          <span className="discoverSongText"><strong title={track.title}>{track.title}</strong><small>{track.artist}</small></span>
        </li>)}
      </ul>
    </section> : null}

    {ready?.artists.length ? <section className="discoverSection" aria-labelledby="discover-artists">
      <h2 id="discover-artists" className="discoverHeading">Artists you might like</h2>
      <ul className="discoverSongList">
        {ready.artists.map(artist => <li key={artist.name}>
          <DiscoverCover title={artist.name} artist="" retryEpoch={ready?.generatedAt ?? 0} person lookup />
          <span className="discoverSongText"><button type="button" className="discoverName" onClick={() => openLink(artist.url)} title={artist.name}>{artist.name}</button>
            <small title={listNames(artist.because)}>Because you play {listNames(artist.because)}{artist.seedCount > artist.because.length ? ` and ${artist.seedCount - artist.because.length} more` : ""}</small>
          </span>
          {!phone && notForMe ? <button type="button" className="discoverPick" aria-label={`Not for me: ${artist.name}`} title="Not for me" onClick={() => dismissArtist(artist.name)}><UserX size={16} /></button> : null}
        </li>)}
      </ul>
    </section> : null}

    {ready && !ready.artists.length && !ready.tracks.length ? <p className="discoverNotice">No new recommendations yet.</p> : null}

    {picked.size ? <div className="discoverTray" role="region" aria-label="Picked songs">
      <span>{picked.size} song{picked.size === 1 ? "" : "s"} picked</span>
      <OpticalButton type="button" className="softButton" onClick={() => setPicked(new Map())}>Clear</OpticalButton>
      <OpticalButton primary type="button" className="heroMain" onClick={sendPicked}><Plus size={15} /><span>Send to Downloads</span></OpticalButton>
    </div> : null}

  </section>;
}
