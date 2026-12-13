import { describe, expect, it } from 'vitest';
import { audioSyncOffsetMs, profileEncoderPreset, profileInputOptions, profileOutputOptions, REALTIME_VIDEO_OPTIONS, resolveFfmpegProfile } from '../src/modules/streaming/ffmpeg';

describe('Discord-compatible video encoding options', () => {
    it('disables B-frames to match the SPS max_num_reorder_frames=0 rewrite', () => {
        expect(REALTIME_VIDEO_OPTIONS).toEqual(['-bf', '0']);
    });
});

describe('optional audio/video sync calibration', () => {
    it('defaults to zero and clamps offsets to five seconds', () => {
        expect(audioSyncOffsetMs('')).toBe(0);
        expect(audioSyncOffsetMs('not-a-number')).toBe(0);
        expect(audioSyncOffsetMs('120')).toBe(120);
        expect(audioSyncOffsetMs('-75')).toBe(-75);
        expect(audioSyncOffsetMs('9000')).toBe(5000);
        expect(audioSyncOffsetMs('-9000')).toBe(-5000);
    });
});

describe('FFmpeg input resilience', () => {
    it('applies corrupt-packet tolerance to default IPTV and on-demand HTTP streams', () => {
        const iptv = profileInputOptions('default', 'iptv', 'https://iptv.example/live.m3u8');
        const media = profileInputOptions('default', 'media', 'http://media.example/stream.m3u8');
        for (const options of [iptv, media]) {
            expect(options).toContain('+discardcorrupt');
            expect(options).toContain('-max_error_rate');
            expect(options).toContain('1');
            expect(options).toContain('-reconnect');
            expect(options).toContain('-reconnect_streamed');
        }
    });

    it('keeps the low-latency profile while retaining corrupt-packet tolerance and reconnect', () => {
        const options = profileInputOptions('low-latency', 'iptv', 'https://iptv.example/live.m3u8');
        expect(options).toContain('+nobuffer+discardcorrupt');
        expect(options).toContain('-flags');
        expect(options).toContain('low_delay');
        expect(options).toContain('-reconnect');
    });

    it('does not add HTTP reconnect flags to local media files', () => {
        const options = profileInputOptions('default', 'media', '/media/movie.mkv');
        expect(options).toContain('+discardcorrupt');
        expect(options).not.toContain('-reconnect');
    });
});


describe('Platform Streams live FFmpeg profile', () => {
    it('cannot be overridden by a caller-supplied profile', () => {
        expect(resolveFfmpegProfile('platform', 'quality', 'iptv-resilience')).toBe('platform-live');
        expect(resolveFfmpegProfile('platform', 'low-latency', 'default')).toBe('platform-live');
    });

    it('preserves explicit IPTV profiles for IPTV playback', () => {
        expect(resolveFfmpegProfile('iptv', 'iptv-resilience', 'default')).toBe('iptv-resilience');
        expect(resolveFfmpegProfile('iptv', undefined, 'smooth')).toBe('smooth');
        expect(resolveFfmpegProfile('iptv', 'platform-live', 'default')).toBe('platform-live');
    });
    it('uses jitter-tolerant input buffering and reconnects for YouTube/Twitch HTTP streams', () => {
        const options = profileInputOptions('platform-live', 'platform', 'https://cdn.example/live.m3u8');
        expect(options).toContain('+genpts+discardcorrupt');
        expect(options).toContain('-probesize');
        expect(options).toContain('3000000');
        expect(options).toContain('-analyzeduration');
        expect(options).toContain('-rw_timeout');
        expect(options).toContain('30000000');
        expect(options).toContain('-reconnect');
        expect(options).toContain('-reconnect_on_network_error');
        expect(options).toContain('-reconnect_on_http_error');
        expect(options).not.toContain('+nobuffer+discardcorrupt');
        expect(options).not.toContain('low_delay');
    });

    it('also applies Platform Live read-ahead and recovery when selected for IPTV', () => {
        const options = profileInputOptions('platform-live', 'iptv', 'https://iptv.example/live.m3u8');
        expect(options).toContain('+genpts+discardcorrupt');
        expect(options).toContain('-probesize');
        expect(options).toContain('3000000');
        expect(options).toContain('-reconnect_on_network_error');
        expect(options).toContain('-reconnect_on_http_error');
        expect(options).not.toContain('+nobuffer+discardcorrupt');
        expect(options).not.toContain('low_delay');
    });

    it('keeps the live profile tuned for fast encoding and a bounded output queue', () => {
        expect(profileEncoderPreset('platform-live')).toBe('superfast');
        expect(profileOutputOptions('platform-live')).toEqual(['-max_muxing_queue_size', '2048']);
    });

    it('does not add HTTP reconnect flags to non-HTTP platform inputs', () => {
        const options = profileInputOptions('platform-live', 'platform', 'rtmp://example/live');
        expect(options).not.toContain('-reconnect');
    });
});
