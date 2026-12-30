"use strict";

// Discover: music from outside your library, picked from what Last.fm says is similar to what you own and play.
// Artists you already have and artists marked "not for me" are left out; songs you already have are left out.
const { songArtistCredits, notForMeTest } = require("../analysis/listening-signals.cjs");
const { enrichCatalogTrack } = require("./artwork.cjs");
const { safeDisplayCover } = require("../runtime/remote-cover.cjs");
const { recordingKey, selectedYouTubeId, musicBrainzRecordingUrl } = require("./track-identity.cjs");

const DAY_MS = 24 * 60 * 60 * 1000;
const SEED_ARTISTS = 15;
const MISSING_SONG_ARTISTS = 8;
const MISSING_SONGS_PER_ARTIST = 4;
const RESULT_ARTISTS = 24;
const TOP_TRACK_ARTISTS = 12;
const MAX_REASONS = 3;
// Each further pick led by the same artist you play counts for less, so one favourite can't fill the page.
const REPEAT_LEAD_PENALTY = .6;

const key = (text) => String(text || "").trim().replace(/\s+/g, " ").toLocaleLowerCase();
// "Song (feat. X) - 2011 Remaster" and "song" are the same song for "do I already have it".
function titleKey(title) {
  const noise = /^(?:(?:feat\.?|ft\.?)\s+.+|(?:official\s+)?(?:(?:music|lyric)\s+video|audio|visuali[sz]er)|official\s+video|(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?)$/i;
  return key(title).replace(/\s*[([]([^()[\]]+)[)\]]/g, (whole, part) => noise.test(part.trim()) ? "" : whole)
    .replace(/\s+[-–—]\s+([^-–—]+)$/, (whole, part) => noise.test(part.trim()) ? "" : whole)
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim();
}
const trackKey = (lead, title) => key(lead) + "|" + titleKey(title);

function recordingIds(track) {
  const ids = [];
  for (const raw of [track.recordingId, track.providerId]) {
    const id = raw && recordingKey(raw);
    if (id) ids.push(id);
  }
  if (track.sourceTrackId) {
    const youtube = selectedYouTubeId(track.sourceTrackId);
    const mb = musicBrainzRecordingUrl(track.sourceTrackId);
    if (youtube) ids.push(recordingKey("ytmusic:" + youtube));
    if (mb) ids.push(recordingKey(mb.slice(mb.lastIndexOf("/") + 1)));
  }
  return ids;
}
const providerOf = id => id.slice(0, id.lastIndexOf(":"));
function ownershipIndex() {
  const ownedArtists = new Set(), ownedTracks = new Set(), ids = new Set(), tagged = new Map();
  function add(song, credits) {
    for (const name of credits) ownedArtists.add(key(name));
    const name = trackKey(credits[0], song.title);
    const recording = recordingIds(song);
    if (!recording.length) { ownedTracks.add(name); return; }
    const matches = tagged.get(name) || [];
    matches.push(recording);
    tagged.set(name, matches);
    for (const id of recording) ids.add(id);
  }
  function owns(track, artist = track.artist) {
    const recording = recordingIds(track);
    if (recording.some(id => ids.has(id))) return true;
    const name = trackKey(songArtistCredits({...track, artist})[0], track.title);
    if (ownedTracks.has(name)) return true;
    // Text is still useful when no comparable provider identifiers exist.
    const matches = tagged.get(name);
    return matches?.some(record => !record.some(id => recording.some(candidate =>
      providerOf(candidate) === providerOf(id)))) || false;
  }
  return { ownedArtists, ownedTracks, add, owns };
}
function libraryOwnership(songs) {
  const index = ownershipIndex();
  for (const song of songs) {
    const credits = songArtistCredits(song);
    if (credits.length) index.add(song, credits);
  }
  return index;
}
/** Who you listen to most (plays, likes, recent listening), and what you already own. */
function libraryTaste(songs, hidden, now = Date.now()) {
  const artists = new Map();
  const ownership = ownershipIndex();
  for (const song of songs) {
    const credits = songArtistCredits(song);
    if (!credits.length) continue;
    ownership.add(song, credits);
    const recent = now - (Date.parse(song.lastPlayed || "") || 0) < 30 * DAY_MS;
    const weight = .1 + Math.log1p(Number(song.playCount) || 0) + (song.liked ? 1.5 : 0) + (recent ? .5 : 0);
    credits.forEach((name, index) => {
      if (key(name) === "unknown artist" || hidden({ artistCredits:[name] })) return;
      const entry = artists.get(key(name)) || { name, weight: 0 };
      // The lead artist carries the song; featured artists count for less.
      entry.weight += index === 0 ? weight : weight / 2;
      artists.set(key(name), entry);
    });
  }
  const seeds = [...artists.values()].sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name)).slice(0, SEED_ARTISTS);
  const top = seeds[0]?.weight || 1;
  // Square-rooted so a favourite with ten times the plays leads, but doesn't drown out everyone else.
  seeds.forEach((seed) => { seed.weight = Math.sqrt(seed.weight / top); });
  return { seeds, ...ownership };
}

// Every lookup is tried; one artist Last.fm doesn't know shouldn't sink the rest. A rejected key stops everything.
async function settleAll(items, lookup, onFailure) {
  const results = await Promise.allSettled(items.map(lookup));
  const failure = results.find((result) => result.status === "rejected");
  const rejectedKey = results.find(result => result.status === "rejected" && result.reason?.code === "bad-key");
  if (rejectedKey) throw rejectedKey.reason;
  if (failure) {
    if (results.every(result => result.status === "rejected")) throw failure.reason;
    onFailure(failure.reason);
  }
  return results.map((result) => (result.status === "fulfilled" ? result.value : []));
}

function addReason(entry, reason, amount) {
  entry.score += amount;
  const existing = entry.reasons.find((item) => item.name === reason);
  if (existing) existing.amount += amount; else entry.reasons.push({ name: reason, amount });
}
const because = (entry) => entry.reasons.sort((a, b) => b.amount - a.amount).slice(0, MAX_REASONS).map((item) => item.name);

function diversify(entries, limit) {
  const pool = [...entries].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const leads = new Map();
  const picked = [];
  while (picked.length < limit && pool.length) {
    let best = 0; let bestScore = -Infinity;
    pool.forEach((entry, index) => {
      const score = entry.score / (1 + REPEAT_LEAD_PENALTY * (leads.get(because(entry)[0]) || 0));
      if (score > bestScore) { bestScore = score; best = index; }
    });
    const [entry] = pool.splice(best, 1);
    picked.push(entry);
    const lead = because(entry)[0];
    leads.set(lead, (leads.get(lead) || 0) + 1);
  }
  return picked;
}

async function discover({ songs, taste: preparedTaste, onDegraded = () => {}, hiddenArtists = [], client, now = Date.now(), catalog, cachedArtwork, active = () => true, onProgress = () => {}, trace = () => {} }) {
  const hidden = notForMeTest([], hiddenArtists);
  const taste = preparedTaste || libraryTaste(songs, hidden, now);
  let degraded;
  const noteFailure = error => { degraded = error; onDegraded(); };
  if (!taste.seeds.length) return { status: "no-taste", generatedAt: now, seeds: [], artists: [], tracks: [] };

  const similarStart=performance.now();
  const similar = await settleAll(taste.seeds, (seed) => client.similarArtists(seed.name), noteFailure);
  trace("similar-artists",{ms:Math.round(performance.now()-similarStart),count:taste.seeds.length});
  const artists = new Map();
  taste.seeds.forEach((seed, index) => {
    for (const candidate of similar[index]) {
      const id = key(candidate.name);
      if (taste.ownedArtists.has(id) || hidden({ artistCredits:[candidate.name] })) continue;
      const entry = artists.get(id) || { name: candidate.name, url: candidate.url, score: 0, reasons: [] };
      addReason(entry, seed.name, seed.weight * candidate.match);
      artists.set(id, entry);
    }
  });
  const rankedArtists = diversify(artists.values(), RESULT_ARTISTS);
  const favourites=taste.seeds.slice(0,MISSING_SONG_ARTISTS);
  const topTracks=new Array(Math.min(rankedArtists.length,TOP_TRACK_ARTISTS));
  const favouriteTracks=new Array(favourites.length);
  const completedArtists=new Set(),enrichedArtists=new Set();
  const filter=(list,name)=>list.filter(track=>!hidden({...track,artist:track.artist||name})&&!taste.owns(track,track.artist||name)).map(track=>({...track,artist:track.artist||name}));
  const snapshot=(partial=false,raw=false)=>({
    status:"ready",generatedAt:now,seeds:taste.seeds.map(seed=>seed.name),
    artists:rankedArtists.flatMap((artist,index)=>partial&&!(raw?completedArtists:enrichedArtists).has(index)?[]:[{
      name:artist.name,url:artist.url,because:because(artist),seedCount:artist.reasons.length,topTracks:topTracks[index]||[]
    }]),
    tracks:favouriteTracks.flatMap(list=>list||[]),...(partial?{partial:true}:{})
  });
  // One bounded artist-level search supplies all matching recommended tracks.
  // Only already-selected public recommendations reach the artwork catalog, not library contents.
  const batches=new Map(), waiting=[];
  let catalogRunning=0;
  function pump(){
    while(catalogRunning<2&&waiting.length){
      const priority=waiting.findIndex(job=>job.source==="recommended");
      const {name,tracks,source,finish}=waiting.splice(priority<0?0:priority,1)[0];
      if(!active()){finish([]);continue;}
      catalogRunning++;
      Promise.resolve().then(()=>catalog(name,tracks,source)).then(items=>finish(Array.isArray(items)?items:[]),()=>finish([]))
        .finally(()=>{catalogRunning--;pump();});
    }
  }
  async function enrich(name,tracks,source){
    if(cachedArtwork&&active())tracks=await Promise.all(tracks.map(async track=>{
      if(safeDisplayCover(track.coverUrl)||!active())return track;
      try{const art=await cachedArtwork(track);return {...track,...art,durationMs:track.durationMs||art.durationMs};}catch{return track;}
    }));
    if(!catalog||!active()||!tracks.length||tracks.every(track=>safeDisplayCover(track.coverUrl)&&track.identity))return tracks;
    const id=key(name);
    let batch=batches.get(id);
    if(!batch){
      batch=new Promise(finish=>waiting.push({name,tracks,source,finish}));
      batches.set(id,batch);pump();
    }
    const items=await batch;
    if(!active())return tracks;
    const began=performance.now();
    const enriched=tracks.map(track=>enrichCatalogTrack(track,items,trace));
    trace("identity-match",{ms:Math.round(performance.now()-began),total:tracks.length,attached:enriched.filter(t=>t.coverUrl).length});
    return enriched;
  }
  let published=false,firstDeadline;
  function publish(force=false){
    if(published||!active())return;
    const count=topTracks.reduce((n,list,index)=>n+((force||enrichedArtists.has(index))?list?.length||0:0),0);
    const fallbackCount=favouriteTracks.reduce((n,list)=>n+(list?.length||0),0);
    if((force&&count+fallbackCount>0)||count>=3||(completedArtists.size===topTracks.length&&(count||fallbackCount))){
      published=true;clearTimeout(firstDeadline);onProgress(snapshot(true,force));
    }
  }
  function armFirstDeadline(){if(!published&&firstDeadline===undefined)firstDeadline=setTimeout(()=>{firstDeadline=undefined;publish(true);},450);}
  const rankedJobs=settleAll(rankedArtists.slice(0,TOP_TRACK_ARTISTS),async(artist)=>{
    if(!active())return [];
    const index=rankedArtists.indexOf(artist);
    const tracks=filter(await client.topTracks(artist.name),artist.name);
    topTracks[index]=tracks;
    completedArtists.add(index);armFirstDeadline();
    topTracks[index]=await enrich(artist.name,tracks,"recommended");
    enrichedArtists.add(index);publish();
    return topTracks[index];
  }, noteFailure);
  const favouriteJobs=settleAll(favourites,async seed=>{
    if(!active())return [];
    const index=favourites.indexOf(seed);
    const tracks=filter(await client.topTracks(seed.name,15),seed.name).slice(0,MISSING_SONGS_PER_ARTIST);
    favouriteTracks[index]=tracks;armFirstDeadline();
    favouriteTracks[index]=await enrich(seed.name,tracks,"popular");
    publish();return favouriteTracks[index];
  }, noteFailure);
  try{
    await Promise.all([rankedJobs,favouriteJobs]);
    const result=snapshot();
    if(degraded&&!result.artists.length&&!result.tracks.length)throw degraded;
    return result;
  }finally{clearTimeout(firstDeadline);}
}

/** A saved result without anything you've since added to your library or marked "not for me". */
function withoutOwned(result, { songs, ownership, hiddenArtists = [] }) {
  if (result?.status !== "ready") return result;
  const hidden = notForMeTest([], hiddenArtists);
  const { ownedArtists, owns } = ownership || libraryOwnership(songs);
  const keep = (artist) => !ownedArtists.has(key(artist)) && !hidden({ artistCredits:[artist] });
  return { ...result,
    artists: result.artists.filter((artist) => keep(artist.name))
      .map((artist) => ({ ...artist, topTracks: artist.topTracks.filter((track) => !hidden({ ...track, artist: track.artist || artist.name }) && !owns(track, track.artist || artist.name)) })),
    tracks: result.tracks.filter((track) => !owns(track) && !hidden(track)) };
}

// Refresh may leave the same exact recommendation without a catalog match.
// Retain its previous validated artwork only when identity has not changed.
function reuseRecommendationArtwork(result,previous){
  if(result?.status!=="ready"||previous?.status!=="ready")return result;
  const identity=track=>JSON.stringify([key(track.title),key(track.artist),track.url]);
  const old=new Map([...previous.tracks,...previous.artists.flatMap(artist=>artist.topTracks)].map(track=>[identity(track),track]));
  const reuse=track=>{
    if(safeDisplayCover(track.coverUrl))return track;
    const before=old.get(identity(track));
    if(!before||!safeDisplayCover(before.coverUrl)||
      (track.providerId&&before.providerId!==track.providerId)||
      (track.recordingId&&before.recordingId!==track.recordingId)||
      (track.album&&key(track.album)!==key(before.album))||
      (track.durationMs&&(!before.durationMs||Math.abs(track.durationMs-before.durationMs)>5000)))return track;
    const alternatives=(before.coverAlternatives||[]).filter(safeDisplayCover).slice(0,6);
    return {...track,coverUrl:before.coverUrl,providerId:track.providerId||before.providerId,
      album:track.album||before.album,durationMs:track.durationMs||before.durationMs,
      identity:track.identity||before.identity,recordingId:track.recordingId||before.recordingId,artistIds:track.artistIds||before.artistIds,catalogArtistIds:track.catalogArtistIds||before.catalogArtistIds,catalogAlbumId:track.catalogAlbumId||before.catalogAlbumId,
      ...(safeDisplayCover(before.fallbackCoverUrl)?{fallbackCoverUrl:before.fallbackCoverUrl}:{}),...(alternatives.length?{coverAlternatives:alternatives}:{})};
  };
  return {...result,artists:result.artists.map(artist=>({...artist,topTracks:artist.topTracks.map(reuse)})),tracks:result.tracks.map(reuse)};
}
module.exports = { discover, withoutOwned, libraryTaste, libraryOwnership, titleKey, reuseRecommendationArtwork };
