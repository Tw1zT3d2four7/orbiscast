import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { ChevronLeft, ChevronRight, Play, Radio, Search } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { PageHeader, Button, Field, Input, Notice, Select, StatusPill } from '@/components';
import { api } from '@/lib/api';
import { qk, useDiscordFavorites, useDiscordStatus, usePageTitle } from '@/lib/hooks';
import type { DiscordFavorite, PlatformDestinationGuild, PlatformSearchResult, YouTubeChannelVideo } from '@/lib/types';

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : 'The request could not be completed.';
}

export default function PlatformStreamsPage() {
    usePageTitle('Platform Streams');
    const client = useQueryClient();
    const discord = useDiscordStatus();
    const favorites = useDiscordFavorites();
    const [destinations, setDestinations] = useState<PlatformDestinationGuild[]>([]);
    const [guildId, setGuildId] = useState('');
    const [platform, setPlatform] = useState<'youtube' | 'twitch'>('youtube');
    const [query, setQuery] = useState('');
    const [results, setResults] = useState<PlatformSearchResult[]>([]);
    const [videos, setVideos] = useState<YouTubeChannelVideo[]>([]);
    const [videoChannel, setVideoChannel] = useState<{ url: string; name: string; total: number | null } | null>(null);
    const [offset, setOffset] = useState(0);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [message, setMessage] = useState<string | null>(null);

    useEffect(() => {
        let active = true;
        api.platformStreams.destinations().then(result => {
            if (!active) return;
            setDestinations(result.guilds);
            setGuildId(current => current || result.guilds[0]?.id || '');
        }).catch(reason => { if (active) setError(errorText(reason)); });
        return () => { active = false; };
    }, []);

    const selectedGuild = destinations.find(guild => guild.id === guildId) ?? destinations[0];
    const enabledFavorites = favorites.data?.favorites.filter(item => item.enabled) ?? [];
    const destination = platform === 'youtube' ? selectedGuild?.youtube : selectedGuild?.twitch;
    const destinationError = platform === 'youtube' ? selectedGuild?.youtubeError : selectedGuild?.twitchError;

    const play = async (itemPlatform: 'youtube' | 'twitch', url: string) => {
        if (!guildId) { setError('The streaming account and Discord bot do not share an available server.'); return; }
        setBusy(true); setError(null); setMessage(null);
        try {
            const result = await api.platformStreams.play({ platform: itemPlatform, url, guildId });
            setMessage(result.message);
            await client.invalidateQueries({ queryKey: qk.playback });
        } catch (reason) { setError(errorText(reason)); }
        finally { setBusy(false); }
    };

    const playVideo = async (url: string) => {
        if (!guildId) { setError('The streaming account and Discord bot do not share an available server.'); return; }
        setBusy(true); setError(null); setMessage(null);
        try {
            const result = await api.platformStreams.playVideo({ url, guildId });
            setMessage(result.message);
            await client.invalidateQueries({ queryKey: qk.playback });
        } catch (reason) { setError(errorText(reason)); }
        finally { setBusy(false); }
    };

    const browseChannel = async (url: string, name: string, nextOffset = 0) => {
        setBusy(true); setError(null); setMessage(null);
        try {
            const page = await api.platformStreams.youtubeVideos(url, nextOffset);
            setVideos(page.videos);
            setVideoChannel({ url, name, total: page.total });
            setOffset(nextOffset);
        } catch (reason) { setError(errorText(reason)); }
        finally { setBusy(false); }
    };

    const browseFavorite = (favorite: DiscordFavorite) => browseChannel(favorite.url, favorite.name);

    const submitSearch = async (event: FormEvent) => {
        event.preventDefault();
        setBusy(true); setError(null); setMessage(null); setVideos([]); setVideoChannel(null);
        try {
            const result = platform === 'youtube'
                ? await api.platformStreams.searchYouTube(query)
                : await api.platformStreams.lookupTwitch(query);
            setResults(result.results);
            if (!result.results.length) setMessage('No live results matched that search.');
        } catch (reason) { setError(errorText(reason)); setResults([]); }
        finally { setBusy(false); }
    };

    return (
        <>
            <PageHeader title="Platform Streams" meta="YouTube and Twitch playback, favorites, and live search" />
            <div className="mx-auto w-full max-w-[1500px] space-y-6 p-3 sm:p-5 xl:p-6">
                <section className="rounded-3xl border border-border/70 bg-surface p-4 sm:p-6">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div><h2 className="text-lg font-semibold text-text">Playback destination</h2><p className="mt-1 text-sm text-text-muted">Playback routes automatically to the correct voice channel under Platform Streams.</p></div>
                        <StatusPill tone={discord.data?.streamer === 'online' ? 'live' : 'warn'}>{discord.data?.streamer === 'online' ? 'Streamer online' : 'Streamer offline'}</StatusPill>
                    </div>
                    <div className="mt-4 grid gap-4 md:grid-cols-2">
                        <Field label="Discord server" htmlFor="platform-guild">
                            <Select id="platform-guild" value={guildId} onChange={event => setGuildId(event.target.value)}>
                                {destinations.map(guild => <option key={guild.id} value={guild.id}>{guild.name}</option>)}
                            </Select>
                        </Field>
                        <div className="flex items-center gap-3 rounded-2xl border border-border/60 bg-surface-container/60 p-3 text-sm">
                            <Radio size={18} className="shrink-0 text-live" />
                            <div><p className="font-medium text-text">{destination?.name ?? (platform === 'youtube' ? 'YouTube Stream' : 'Twitch Streams')}</p><p className="text-xs text-text-muted">{destination ? 'Verified destination in Platform Streams' : destinationError ?? 'Destination not configured'}</p></div>
                        </div>
                    </div>
                    {!destinations.length ? <Notice tone="info" title="No shared Discord server">The Discord bot and streaming account must both be members of a server before WebUI playback can start.</Notice> : null}
                </section>

                <section className="grid gap-6 xl:grid-cols-[0.9fr_1.1fr]">
                    <div className="space-y-6">
                        <section className="rounded-3xl border border-border/70 bg-surface p-4 sm:p-6">
                            <div className="flex items-center justify-between gap-3">
                                <div><h2 className="text-lg font-semibold text-text">YouTube favorites</h2><p className="mt-1 text-sm text-text-muted">Browse uploads from your saved YouTube channels.</p></div>
                                <Link to="/discord" className="text-xs font-medium text-primary hover:underline">Manage favorites</Link>
                            </div>
                            <div className="mt-4 space-y-2">
                                {enabledFavorites.filter(item => item.platform === 'youtube').map(favorite => <div key={favorite.id} className="flex flex-wrap items-center gap-3 rounded-2xl border border-border/60 bg-surface-container/50 p-3">
                                    <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-bg text-text"><Play size={20} /></div>
                                    <div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold text-text">{favorite.name}</p><p className="truncate text-xs text-text-muted">YouTube channel</p></div>
                                    <Button size="sm" variant="secondary" disabled={busy || !guildId} onClick={() => void browseFavorite(favorite)}><Play size={14} /> Browse uploads</Button>
                                </div>)}
                                {!enabledFavorites.some(item => item.platform === 'youtube') ? <p className="rounded-2xl border border-dashed border-border p-5 text-sm text-text-muted">No enabled YouTube favorites. Add YouTube channels in Discord settings.</p> : null}
                            </div>
                            {videoChannel ? <div className="mt-5 border-t border-border/60 pt-4">
                                <div className="flex items-center justify-between gap-2"><div><h3 className="font-semibold text-text">{videoChannel.name} uploads</h3><p className="text-xs text-text-muted">Newest first · 25 videos per page</p></div><Button size="sm" variant="ghost" onClick={() => { setVideoChannel(null); setVideos([]); }}>Close</Button></div>
                                <div className="mt-3 space-y-2">
                                    {videos.map(video => <div key={video.id} className="flex items-center gap-3 rounded-xl bg-surface-container/60 p-3"><div className="min-w-0 flex-1"><p className="line-clamp-2 text-sm font-medium text-text">{video.title}</p><p className="text-xs text-text-muted">{video.uploadDate ?? 'Upload date unavailable'}</p></div><Button size="sm" disabled={busy || !guildId} onClick={() => playVideo(video.url)}><Play size={13} /> Play</Button></div>)}
                                    {!videos.length ? <p className="text-sm text-text-muted">No uploads were found for this channel.</p> : null}
                                </div>
                                <div className="mt-3 flex items-center justify-between"><Button size="sm" variant="secondary" disabled={busy || offset === 0} onClick={() => { void browseChannel(videoChannel.url, videoChannel.name, Math.max(0, offset - 25)); }}><ChevronLeft size={14} /> Previous</Button><span className="text-xs text-text-muted">{offset + 1}–{offset + videos.length}{videoChannel.total ? ` of ${videoChannel.total}` : ''}</span><Button size="sm" variant="secondary" disabled={busy || videos.length < 25} onClick={() => { void browseChannel(videoChannel.url, videoChannel.name, offset + 25); }}>Next <ChevronRight size={14} /></Button></div>
                            </div> : null}
                        </section>

                        <section className="rounded-3xl border border-border/70 bg-surface p-4 sm:p-6">
                            <div><h2 className="text-lg font-semibold text-text">Twitch favorites</h2><p className="mt-1 text-sm text-text-muted">Play your saved Twitch channels directly.</p></div>
                            <div className="mt-4 space-y-2">
                                {enabledFavorites.filter(item => item.platform === 'twitch').map(favorite => <div key={favorite.id} className="flex flex-wrap items-center gap-3 rounded-2xl border border-border/60 bg-surface-container/50 p-3">
                                    <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-bg text-text"><Radio size={20} /></div>
                                    <div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold text-text">{favorite.name}</p><p className="truncate text-xs text-text-muted">Twitch channel</p></div>
                                    <Button size="sm" variant="secondary" disabled={busy || !guildId} onClick={() => void play('twitch', favorite.url)}><Play size={14} /> Play live</Button>
                                </div>)}
                                {!enabledFavorites.some(item => item.platform === 'twitch') ? <p className="rounded-2xl border border-dashed border-border p-5 text-sm text-text-muted">No enabled Twitch favorites. Add Twitch channels in Discord settings.</p> : null}
                            </div>
                        </section>
                    </div>

                    <div className="rounded-3xl border border-border/70 bg-surface p-4 sm:p-6">
                        <div><h2 className="text-lg font-semibold text-text">Find a live stream</h2><p className="mt-1 text-sm text-text-muted">Search YouTube live results or look up a Twitch username.</p></div>
                        <form onSubmit={submitSearch} className="mt-4 space-y-4">
                            <Field label="Platform" htmlFor="platform-search-type"><Select id="platform-search-type" value={platform} onChange={event => { setPlatform(event.target.value as 'youtube' | 'twitch'); setResults([]); setError(null); }}><option value="youtube">YouTube live search</option><option value="twitch">Twitch username lookup</option></Select></Field>
                            <Field label={platform === 'youtube' ? 'Search YouTube live streams' : 'Twitch username'} htmlFor="platform-search-query"><Input id="platform-search-query" value={query} onChange={event => setQuery(event.target.value)} placeholder={platform === 'youtube' ? 'Search channels, creators, or gaming topics…' : 'Enter a Twitch username…'} /></Field>
                            <Button type="submit" disabled={busy || query.trim().length < (platform === 'youtube' ? 2 : 1) || !guildId}><Search size={15} /> {busy ? 'Searching…' : platform === 'youtube' ? 'Search YouTube' : 'Look up Twitch'}</Button>
                        </form>
                        {results.length ? <div className="mt-5 space-y-2"><h3 className="text-sm font-semibold text-text">Results</h3>{results.map((item,index) => <div key={item.url + index} className="flex flex-wrap items-center gap-3 rounded-2xl border border-border/60 bg-surface-container/50 p-3"><div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-bg text-text">{item.platform === 'youtube' ? <Play size={20} /> : <Radio size={20} />}</div><div className="min-w-0 flex-1"><p className="line-clamp-2 text-sm font-semibold text-text">{item.title}</p><p className="truncate text-xs text-text-muted">{item.channel}</p></div><Button size="sm" disabled={busy || !guildId} onClick={() => play(item.platform,item.url)}><Play size={14} /> Play</Button></div>)}</div> : null}
                    </div>
                </section>
                {error ? <Notice tone="danger" title="Platform Streams error">{error}</Notice> : null}
                {message ? <Notice tone="info" title="Platform Streams">{message}</Notice> : null}
            </div>
        </>
    );
}
