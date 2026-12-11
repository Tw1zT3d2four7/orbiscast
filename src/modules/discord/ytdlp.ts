import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const execFileAsync = promisify(execFile);
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const ALLOWED_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com', 'twitch.tv', 'www.twitch.tv', 'm.twitch.tv', 'clips.twitch.tv']);

export interface ExternalMediaResult {
    title: string;
    platform: 'youtube' | 'twitch';
    brandingUrl: string | null;
    url: string;
    live: boolean;
    temporaryDirectory: string | null;
}

function validateUrl(rawUrl: string): URL {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname.toLowerCase())) {
        throw new Error('Only HTTPS YouTube and Twitch URLs are supported.');
    }
    if (url.username || url.password) throw new Error('URLs containing credentials are not supported.');
    return url;
}

async function runYtDlp(args: string[], timeout: number): Promise<string> {
    const { stdout } = await execFileAsync('yt-dlp', args, {
        timeout,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
    });
    return stdout.trim();
}

export async function resolveExternalMedia(rawUrl: string): Promise<ExternalMediaResult> {
    const url = validateUrl(rawUrl).toString();
    const metadataText = await runYtDlp([
        '--no-warnings', '--no-playlist', '--skip-download', '--dump-single-json', url,
    ], 45_000);
    const metadata = JSON.parse(metadataText) as {
        title?: string;
        is_live?: boolean;
        url?: string;
        requested_formats?: Array<{ url?: string }>;
        channel_thumbnail?: string;
        uploader_thumbnail?: string;
        thumbnail?: string;
    };
    const title = String(metadata.title ?? 'External stream').slice(0, 180);
    if (metadata.is_live) {
        const streamUrl = metadata.url ?? metadata.requested_formats?.find(item => item.url)?.url;
        if (!streamUrl) throw new Error('yt-dlp did not return a playable live stream URL.');
        return { title, platform: url.includes('twitch.tv') ? 'twitch' : 'youtube', brandingUrl: metadata.channel_thumbnail ?? metadata.uploader_thumbnail ?? metadata.thumbnail ?? null, url: streamUrl, live: true, temporaryDirectory: null };
    }

    const temporaryDirectory = await mkdtemp(join(tmpdir(), 'orbiscast-ytdlp-'));
    try {
        await runYtDlp([
            '--no-warnings', '--no-playlist', '--format', 'bestvideo*+bestaudio/best',
            '--format-sort', 'res:1080',
            '--max-filesize', String(MAX_DOWNLOAD_BYTES), '--merge-output-format', 'mp4',
            '--output', join(temporaryDirectory, '%(title).150B.%(ext)s'), url,
        ], 30 * 60 * 1000);
        const files = await readdir(temporaryDirectory);
        const playable = files.find(file => /\.(mp4|mkv|webm|m4v|mov)$/i.test(file));
        if (!playable) throw new Error('yt-dlp finished without producing a supported video file.');
        return { title, platform: url.includes('twitch.tv') ? 'twitch' : 'youtube', brandingUrl: metadata.channel_thumbnail ?? metadata.uploader_thumbnail ?? metadata.thumbnail ?? null, url: join(temporaryDirectory, playable), live: false, temporaryDirectory };
    } catch (error) {
        await rm(temporaryDirectory, { recursive: true, force: true });
        throw error;
    }
}

export async function cleanupExternalMedia(directory: string | null): Promise<void> {
    if (directory) await rm(directory, { recursive: true, force: true });
}



export interface YouTubeChannelVideo {
    id: string;
    title: string;
    uploadDate: string | null;
    duration: number | null;
    url: string;
}

/** List a channel's uploads in YouTube's newest-first order. */
export async function listYouTubeChannelVideos(
    rawUrl: string,
    offset = 0,
    limit = 25
): Promise<{ videos: YouTubeChannelVideo[]; total: number | null }> {
    const parsed = validateUrl(rawUrl);
    if (!['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(parsed.hostname.toLowerCase())) {
        throw new Error('A YouTube channel URL is required.');
    }
    if (/\/(watch|live|shorts)\//.test(parsed.pathname) || parsed.pathname === '/watch') {
        throw new Error('Save a YouTube channel URL, not an individual video URL.');
    }
    const start = Math.max(1, Math.floor(offset) + 1);
    const end = start + Math.min(50, Math.max(1, Math.floor(limit))) - 1;
    const channelPath = parsed.pathname.replace(/\/$/, '');
    const videosUrl = /\/videos$/.test(channelPath)
        ? parsed.toString()
        : `${parsed.origin}${channelPath}/videos${parsed.search}`;
    const output = await runYtDlp([
        '--no-warnings', '--flat-playlist', '--dump-json',
        '--playlist-start', String(start), '--playlist-end', String(end),
        videosUrl,
    ], 90_000);
    const entries = output.split(/\r?\n/).filter(Boolean).flatMap(line => {
        try { return [JSON.parse(line) as { id?: string; title?: string; upload_date?: string; release_date?: string; duration?: number }]; }
        catch { return []; }
    });
    const videos = entries.filter(entry => Boolean(entry.id)).map(entry => ({
        id: String(entry.id),
        title: String(entry.title ?? 'Untitled video').slice(0, 180),
        uploadDate: entry.upload_date ?? entry.release_date ?? null,
        duration: typeof entry.duration === 'number' ? entry.duration : null,
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(String(entry.id))}`,
    }));
    videos.sort((a, b) => (b.uploadDate ?? '').localeCompare(a.uploadDate ?? ''));
    return {
        videos,
        total: null,
    };
}

export interface ExternalSearchResult {
    platform: 'youtube' | 'twitch';
    title: string;
    channel: string;
    url: string;
}

/** Search YouTube's live results and return distinct channels currently live. */
export async function searchYouTubeLiveStreams(query: string): Promise<ExternalSearchResult[]> {
    const normalized = query.trim();
    if (normalized.length < 2 || normalized.length > 100) throw new Error('Enter a YouTube search term between 2 and 100 characters.');
    const output = await runYtDlp([
        '--no-warnings', '--flat-playlist', '--dump-single-json', `ytsearch20:${normalized}`,
    ], 60_000);
    const payload = JSON.parse(output) as { entries?: Array<{
        id?: string; title?: string; channel?: string; uploader?: string;
        channel_url?: string; live_status?: string; availability?: string;
    }> };
    const seen = new Set<string>();
    return (payload.entries ?? []).filter(entry => {
        if (!entry.id || entry.live_status !== 'is_live') return false;
        const channelUrl = entry.channel_url ?? '';
        const key = channelUrl || entry.id;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    }).slice(0, 20).map(entry => ({
        platform: 'youtube' as const,
        title: String(entry.title ?? 'YouTube livestream').slice(0, 180),
        channel: String(entry.channel ?? entry.uploader ?? 'YouTube channel').slice(0, 100),
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(entry.id!)}`,
    }));
}

/** Resolve a Twitch username without accepting arbitrary external URLs. */
export function twitchChannelUrl(username: string): string {
    const normalized = username.trim().replace(/^@/, '');
    if (!/^[a-zA-Z0-9_]{1,25}$/.test(normalized)) {
        throw new Error('Enter a valid Twitch username.');
    }
    return `https://www.twitch.tv/${normalized}`;
}


/** Resolve a saved YouTube channel page to its current live broadcast. */
export async function resolveLiveFavorite(
    platform: 'youtube' | 'twitch',
    rawUrl: string
): Promise<ExternalMediaResult> {
    const parsed = validateUrl(rawUrl);
    let liveUrl = parsed.toString();
    if (platform === 'youtube' && parsed.hostname.endsWith('youtube.com') &&
        /^\/@[^/]+\/?$/.test(parsed.pathname)) {
        liveUrl = `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}/streams`;
    }
    if (platform === 'youtube' && !(parsed.hostname.endsWith('youtube.com') && /\/(watch|live)\b/.test(parsed.pathname))) {
        const output = await runYtDlp([
            '--no-warnings', '--flat-playlist', '--dump-json', '--playlist-end', '30', liveUrl,
        ], 60_000);
        const entries = output.split(/\r?\n/).filter(Boolean).flatMap(line => {
            try { return [JSON.parse(line) as { id?: string; live_status?: string }]; }
            catch { return []; }
        });
        const live = entries.find(entry => entry.id && entry.live_status === 'is_live');
        if (!live?.id) throw new Error('No active livestream was found on this YouTube channel.');
        liveUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(live.id)}`;
    }
    const metadataText = await runYtDlp([
        '--no-warnings', '--no-playlist', '--skip-download', '--dump-single-json', liveUrl,
    ], 45_000);
    const metadata = JSON.parse(metadataText) as { title?: string; is_live?: boolean; url?: string; requested_formats?: Array<{ url?: string }>; channel_thumbnail?: string; uploader_thumbnail?: string; thumbnail?: string };
    if (!metadata.is_live) throw new Error(`This ${platform === 'youtube' ? 'YouTube' : 'Twitch'} channel is not live right now.`);
    const streamUrl = metadata.url ?? metadata.requested_formats?.find(item => item.url)?.url;
    if (!streamUrl) throw new Error('yt-dlp did not return a playable live stream URL.');
    return {
        title: String(metadata.title ?? 'External livestream').slice(0, 180),
        platform,
        brandingUrl: metadata.channel_thumbnail ?? metadata.uploader_thumbnail ?? metadata.thumbnail ?? null,
        url: streamUrl,
        live: true,
        temporaryDirectory: null,
    };
}
