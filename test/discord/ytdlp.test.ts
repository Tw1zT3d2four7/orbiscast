import { describe, expect, it } from 'vitest';
import { twitchChannelUrl } from '../../src/modules/discord/ytdlp';

describe('Twitch channel lookup', () => {
    it('normalizes a Twitch username to its canonical channel URL', () => {
        expect(twitchChannelUrl('@Example_Channel')).toBe('https://www.twitch.tv/Example_Channel');
    });

    it.each(['', 'two words', 'https://example.com', 'name/extra', 'a'.repeat(26)])(
        'rejects invalid Twitch usernames: %s',
        username => {
            expect(() => twitchChannelUrl(username)).toThrow('valid Twitch username');
        }
    );
});
