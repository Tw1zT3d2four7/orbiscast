import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonInteraction,
    ButtonStyle,
    ChannelType,
    ChatInputCommandInteraction,
    Client,
    EmbedBuilder,
    GatewayIntentBits,
    GuildMember,
    MessageFlags,
    Partials,
    PermissionFlagsBits,
    REST,
    Routes,
    SlashCommandBuilder,
    StringSelectMenuBuilder,
    type AutocompleteInteraction,
    type Interaction,
    type StringSelectMenuInteraction,
} from 'discord.js';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Db } from '../database/client';
import { channelRef, findVisibleChannelByRef, getChannelById, getGuildSettings, listGuildSettings, listVisibleChannels, queryProgrammes } from '../database/repo';
import type { SettingsService } from '../settings';
import type { PlaybackEngine } from '../playback/engine';
import type { IptvService } from '../iptv/service';
import type { MediaService } from '../media/service';
import { cleanupExternalMedia, listYouTubeChannelVideos, resolveExternalMedia, resolveLiveFavorite, searchYouTubeLiveStreams, twitchChannelUrl } from './ytdlp';
import { getLogger } from '../../utils/logger';
import {
    getStreamerGuildIds,
    getStreamerStatus,
    initializeStreamer,
    onStreamerGuildJoin,
    reconnectStreamer,
    shutdownStreamer,
} from '../streaming';
import { ProgrammeEmbedProcessor } from '../embeds/programme';
import { classifyPlaybackCategory, hasAllowedDiscordRole } from './voice-routing';
import { formatChannelLabel } from '../../utils/channels';
import { StreamerOnboarding } from '../setup/onboarding';
import { buildBotInviteUrl } from '../setup/invite';
import type { ConnectionState, DiscordStatusDto, GuildDto, PlaybackStateDto } from '../../shared/types';
import type { MediaQuality } from '../../shared/types';
import type { ProgrammeEntry } from '../../interfaces/iptv';

const logger = getLogger();

type EspnOdds = { spread: string; total: string; moneyline: string; source: string };
type EspnSport = { sport: string; league: string };

const ESPN_SPORTS: Array<{ keywords: string[]; sport: string; league: string }> = [
    { keywords: ['nfl', 'national football league'], sport: 'football', league: 'nfl' },
    { keywords: ['ncaaf', 'college football', 'ncaa football'], sport: 'football', league: 'college-football' },
    { keywords: ['nba'], sport: 'basketball', league: 'nba' },
    { keywords: ['ncaab', 'college basketball', 'ncaa basketball'], sport: 'basketball', league: 'mens-college-basketball' },
    { keywords: ['wnba'], sport: 'basketball', league: 'wnba' },
    { keywords: ['nhl'], sport: 'hockey', league: 'nhl' },
    { keywords: ['mlb', 'baseball'], sport: 'baseball', league: 'mlb' },
    { keywords: ['epl', 'premier league'], sport: 'soccer', league: 'eng.1' },
    { keywords: ['mls'], sport: 'soccer', league: 'usa.1' },
];

const espnOddsCache = new Map<string, { expiresAt: number; events: unknown[] }>();

function resolveEspnSport(category: string, channelName: string, title: string): EspnSport | null {
    const haystack = `${category} ${channelName} ${title}`.toLowerCase();
    const match = ESPN_SPORTS.find(item => item.keywords.some(keyword => haystack.includes(keyword)));
    return match ? { sport: match.sport, league: match.league } : null;
}

function readEspnOdds(event: any): EspnOdds | null {
    const competition = event?.competitions?.[0];
    const competitors = competition?.competitors ?? [];
    if (competitors.length < 2) return null;
    const home = competitors.find((item: any) => item.homeAway === 'home') ?? competitors[0];
    const away = competitors.find((item: any) => item.homeAway === 'away') ?? competitors[1];
    const availableOdds = Array.isArray(competition?.odds) ? competition.odds : [];
    const odds = availableOdds.find((entry: any) =>
        entry?.pointSpread || entry?.overUnder !== undefined || entry?.moneyline
    ) ?? availableOdds[0] ?? {};
    const pointSpread = odds.pointSpread ?? {};
    const homeSpread = pointSpread.home?.close?.line ?? pointSpread.home?.open?.line;
    const awaySpread = pointSpread.away?.close?.line ?? pointSpread.away?.open?.line;
    const spread = homeSpread !== undefined && homeSpread !== null && homeSpread !== ''
        ? `${home.team?.abbreviation ?? 'Home'} ${homeSpread}`
        : awaySpread !== undefined && awaySpread !== null && awaySpread !== ''
            ? `${away.team?.abbreviation ?? 'Away'} ${awaySpread}`
            : String(odds.details ?? '');
    const total = odds.overUnder === undefined || odds.overUnder === null ? '' : String(odds.overUnder);
    const moneyline = odds.moneyline ?? {};
    const homeMl = moneyline.home?.close?.odds ?? moneyline.home?.open?.odds ?? '';
    const awayMl = moneyline.away?.close?.odds ?? moneyline.away?.open?.odds ?? '';
    const ml = homeMl !== '' || awayMl !== ''
        ? `${home.team?.abbreviation ?? 'Home'} ${homeMl || 'N/A'} / ${away.team?.abbreviation ?? 'Away'} ${awayMl || 'N/A'}`
        : '';
    if (!spread && !total && !ml) return null;
    return { spread, total, moneyline: ml, source: odds.provider?.name ?? odds.provider?.displayName ?? 'ESPN scoreboard' };
}

function matchEspnEvent(events: unknown[], title: string): EspnOdds | null {
    const normalized = title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!normalized) return null;
    const tokens = normalized.split(/\s+/).filter(token => token.length >= 3);
    const candidates = events.map((event: any) => {
        const competition = event?.competitions?.[0];
        const competitors = competition?.competitors ?? [];
        const matchedTeams = competitors.filter((competitor: any) => {
            const names = [
                competitor.team?.displayName,
                competitor.team?.shortDisplayName,
                competitor.team?.abbreviation,
            ].filter(Boolean).map((value: string) => String(value).toLowerCase());
            return names.some((name: string) =>
                normalized.includes(name) ||
                name.split(/\s+/).some((word: string) => word.length >= 3 && tokens.includes(word))
            );
        });
        return { event, score: matchedTeams.length };
    }).filter(item => item.score >= 2).sort((a, b) => b.score - a.score);
    return candidates[0] ? readEspnOdds(candidates[0].event) : null;
}

async function fetchEspnOdds(sport: EspnSport, title: string): Promise<EspnOdds | null> {
    const now = new Date();
    const dates = [0, 1].map(offset => {
        const date = new Date(now);
        date.setUTCDate(date.getUTCDate() + offset);
        return date.toISOString().slice(0, 10).replace(/-/g, '');
    });
    for (const date of dates) {
        const key = `${sport.sport}/${sport.league}/${date}`;
        let events = espnOddsCache.get(key)?.events;
        if (!events || (espnOddsCache.get(key)?.expiresAt ?? 0) <= Date.now()) {
            try {
                const response = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${sport.sport}/${sport.league}/scoreboard?dates=${date}`, {
                    headers: { accept: 'application/json', 'user-agent': 'OrbisCast/1.0' },
                    signal: AbortSignal.timeout(4500),
                });
                if (!response.ok) continue;
                const payload = await response.json() as { events?: unknown[] };
                events = Array.isArray(payload.events) ? payload.events : [];
                espnOddsCache.set(key, { events, expiresAt: Date.now() + 5 * 60 * 1000 });
            } catch {
                continue;
            }
        }
        const odds = matchEspnEvent(events, title);
        if (odds) return odds;
    }
    return null;
}

const COMMANDS_PER_PAGE = 20;

type ChannelPageItem =
    | { kind: 'media'; sourceId: number; label: string }
    | { kind: 'iptv'; id: number; label: string };

export interface DiscordValidationResult {
    ok: boolean;
    botTag?: string;
    streamerTag?: string;
    error?: string;
}

/**
 * Owns the bot client and all Discord command handling. The self-bot voice
 * connection lives in the streaming module and is driven by PlaybackEngine.
 */
export class DiscordService {
    private client: Client | null = null;
    private botState: ConnectionState = 'offline';
    private streamerState: ConnectionState = 'offline';
    private botTag: string | null = null;
    private streamerTag: string | null = null;
    private error: string | null = null;
    private reconnectLock: Promise<void> | null = null;
    private applicationId: string | null = null;
    private streamerJoinUnsubscribe: (() => void) | null = null;
    private readonly onboarding: StreamerOnboarding;
    private lastAnnouncedPlaybackKey: string | null = null;
    private readonly pendingPlaybackAnnouncements = new Set<string>();
    private voiceStatusChannelId: string | null = null;
    private announcementCleanupTimer: NodeJS.Timeout | null = null;
    private readonly youtubeVideoLists = new Map<string, { channelUrl: string; channelName: string; total: number | null }>();
    private readonly platformSearchResults = new Map<string, Array<{ url: string; channel: string; title: string }>>();

    constructor(
        private readonly db: Db,
        private readonly settings: SettingsService,
        private readonly playback: PlaybackEngine,
        private readonly iptv: IptvService,
        private readonly media: MediaService,
        private readonly events: EventEmitter
    ) {
        this.onboarding = new StreamerOnboarding({
            getClient: () => this.client,
            notify: () => this.emit(),
        });
        this.events.on('playback', this.handlePlaybackAnnouncement);
    }

    /**
     * Starts both Discord clients when tokens are configured.
     */
    async start(): Promise<void> {
        const { botToken, userToken } = this.settings.getDiscordTokens();
        if (!botToken || !userToken) {
            this.botState = 'offline';
            this.streamerState = 'offline';
            this.error = 'Discord tokens are not configured.';
            this.emit();
            return;
        }

        this.botState = 'connecting';
        this.streamerState = 'connecting';
        this.error = null;
        this.streamerJoinUnsubscribe ??= onStreamerGuildJoin(guildId =>
            this.onboarding.handleStreamerJoined(guildId)
        );
        this.emit();

        await Promise.allSettled([this.startStreamer(userToken), this.startBot(botToken)]);

        if (this.bothOnline()) {
            this.onboarding.start();
        }
    }

    private bothOnline(): boolean {
        return this.botState === 'online' && this.streamerState === 'online';
    }

    /**
     * Recreates both clients after a token change.
     */
    async reconnect(): Promise<DiscordValidationResult> {
        if (this.reconnectLock) {
            await this.reconnectLock;
            return { ok: this.botState === 'online', error: this.error ?? undefined };
        }

        this.reconnectLock = (async () => {
            await this.stop();
            await this.start();
        })();

        try {
            await this.reconnectLock;
            return {
                ok: this.botState === 'online' && this.streamerState === 'online',
                botTag: this.botTag ?? undefined,
                streamerTag: this.streamerTag ?? undefined,
                error: this.error ?? undefined,
            };
        } finally {
            this.reconnectLock = null;
        }
    }

    /**
     * Stops both clients. The self-bot is destroyed, never logged out.
     */
    async stop(): Promise<void> {
        this.streamerJoinUnsubscribe?.();
        this.streamerJoinUnsubscribe = null;
        this.onboarding.stop();
        if (this.announcementCleanupTimer) clearInterval(this.announcementCleanupTimer);
        this.announcementCleanupTimer = null;
        if (this.voiceStatusChannelId && this.client?.isReady()) {
            await this.client.rest.put(`/channels/${this.voiceStatusChannelId}/voice-status`, {
                body: { status: '' },
            }).catch(error => logger.debug(
                `Could not clear voice status during Discord shutdown: ${error instanceof Error ? error.message : String(error)}`
            ));
        }
        this.voiceStatusChannelId = null;
        try {
            this.client?.destroy();
        } catch (error) {
            logger.warn(`Error destroying bot client: ${error}`);
        }
        this.client = null;
        this.botState = 'offline';
        this.botTag = null;
        await shutdownStreamer();
        this.streamerState = 'offline';
        this.streamerTag = null;
        this.emit();
    }

    /**
     * Validates a bot token and a user token without saving them.
     *
     * @param botToken - Discord bot token
     * @param userToken - Discord user token
     */
    async validateTokens(botToken: string, userToken: string): Promise<DiscordValidationResult> {
        try {
            const [bot, user] = await Promise.all([
                fetchDiscordIdentity(botToken, true),
                fetchDiscordIdentity(userToken, false),
            ]);
            this.applicationId = bot.id;
            return { ok: true, botTag: bot.tag, streamerTag: user.tag };
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : 'Token validation failed' };
        }
    }

    /**
     * Returns the status DTO used by the WebUI.
     */
    getStatus(): DiscordStatusDto {
        const stored = new Map(listGuildSettings(this.db).map(row => [row.guildId, row]));
        const guilds: GuildDto[] =
            this.client?.isReady() === true
                ? this.client.guilds.cache.map(guild => {
                      const settings = stored.get(guild.id);
                      return {
                          id: guild.id,
                          name: guild.name,
                          iconUrl: guild.iconURL({ size: 64 }),
                          allowedRoleIds: settings?.allowedRoleIds ?? [],
                          voiceRoutes: settings?.voiceRoutes ?? {},
                          roles: guild.roles.cache
                              .filter(role => role.id !== guild.id)
                              .map(role => ({ id: role.id, name: role.name, color: role.color }))
                              .sort((a, b) => a.name.localeCompare(b.name)),
                          voiceChannels: guild.channels.cache
                              .filter(channel => channel.isVoiceBased())
                              .map(channel => ({ id: channel.id, name: channel.name, guildId: guild.id }))
                              .sort((a, b) => a.name.localeCompare(b.name)),
                      };
                  })
                : [];

        return {
            bot: this.botState,
            streamer: this.streamerState,
            botTag: this.botTag,
            streamerTag: this.streamerTag,
            error: this.error,
            guilds,
            botInviteUrl: this.getBotInviteUrl(),
            streamerGuildIds: getStreamerGuildIds(),
            streamerJoin: this.onboarding.getState(),
        };
    }

    /**
     * Performs a non-disruptive destination permission check for the bot.
     * This does not join the channel or interrupt an active stream.
     */
    async testVoiceChannel(guildId: string, channelId: string): Promise<{ ok: boolean; message: string }> {
        const client = this.client;
        if (!client?.isReady()) return { ok: false, message: 'Discord bot is offline.' };
        const guild = client.guilds.cache.get(guildId);
        if (!guild) return { ok: false, message: 'Discord server is not available to the bot.' };
        const channel = await guild.channels.fetch(channelId).catch(() => null);
        if (!channel || !channel.isVoiceBased()) {
            return { ok: false, message: 'Voice channel was not found. Refresh Discord status and try again.' };
        }
        const member = guild.members.me;
        if (!member) return { ok: false, message: 'Discord bot membership could not be verified.' };
        const permissions = channel.permissionsFor(member);
        const missing: string[] = [];
        if (!permissions?.has(PermissionFlagsBits.ViewChannel)) missing.push('View Channel');
        if (!permissions?.has(PermissionFlagsBits.Connect)) missing.push('Connect');
        if (!permissions?.has(PermissionFlagsBits.Speak)) missing.push('Speak');
        if (missing.length) {
            return { ok: false, message: `Bot is missing voice permissions: ${missing.join(', ')}.` };
        }
        const canSetStatus = permissions.has(PermissionFlagsBits.ManageChannels);
        return {
            ok: true,
            message: canSetStatus
                ? `Destination verified: ${channel.name}. Bot can view, connect, speak, and update voice status.`
                : `Destination verified: ${channel.name}. Playback permissions are present; Manage Channels is missing, so voice-channel status may not update.`,
        };
    }

    /**
     * Resolves a configured voice destination for an IPTV programme category.
     * Invalid or stale assignments are never used.
     */
    resolveVoiceChannel(guildId: string, categoryText: string, titleText = ''): string | null {
        const guild = this.getStatus().guilds.find(item => item.id === guildId);
        if (!guild) return null;
        const routes = getGuildSettings(this.db, guildId).voiceRoutes;
        const category = classifyPlaybackCategory(categoryText, titleText);
        const sportCategories = new Set(['NFL', 'NCAAF', 'NBA', 'NCAAB', 'WNBA', 'NHL', 'MLB', 'EPL', 'ATP', 'WTA', 'Tennis', 'Other Sports']);
        const selected = routes[category] ??
            (sportCategories.has(category) ? routes['Other Sports'] : undefined) ??
            routes['Live Stream'];
        return selected && guild.voiceChannels.some(channel => channel.id === selected) ? selected : null;
    }

    /**
     * Returns the OAuth2 invite URL for the bot.
     */
    getBotInviteUrl(): string | null {
        const { botToken } = this.settings.getDiscordTokens();
        if (!botToken) {
            return null;
        }
        return buildBotInviteUrl(this.client?.user?.id ?? this.applicationId);
    }

    /**
     * Retries adding the streaming account to one guild or all of them.
     *
     * @param guildId - Guild to retry
     */
    retryStreamerJoin(guildId?: string): void {
        this.onboarding.retry(guildId);
    }

    /**
     * Returns the cached Discord client, if online.
     */
    getClient(): Client | null {
        return this.client;
    }

    private async startBot(token: string): Promise<void> {
        const client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildVoiceStates,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.MessageContent,
            ],
            partials: [Partials.Channel],
        });
        this.client = client;

        client.once('clientReady', async () => {
            this.botState = 'online';
            this.botTag = client.user?.tag ?? null;
            this.applicationId = client.user?.id ?? this.applicationId;
            this.error = null;
            logger.info(`Discord bot connected as ${this.botTag}`);
            this.emit();
            this.startAnnouncementMaintenance();

            for (const guild of client.guilds.cache.values()) {
                await this.registerCommands(guild.id).catch(error =>
                    logger.error(`Failed to register commands in ${guild.name}: ${error}`)
                );
            }
        });

        client.on('guildCreate', guild => {
            void this.registerCommands(guild.id).catch(error =>
                logger.error(`Failed to register commands in ${guild.name}: ${error}`)
            );
            this.onboarding.handleGuildCreate(guild);
        });

        client.on('guildDelete', guild => {
            this.onboarding.handleGuildDelete(guild.id);
        });

        client.on('interactionCreate', interaction => {
            void this.handleInteraction(interaction).catch(error => logger.error(`Interaction error: ${error}`));
        });

        client.on('error', error => {
            logger.error(`Discord client error: ${error}`);
            this.error = error.message;
            this.botState = 'error';
            this.emit();
        });

        try {
            await client.login(token);
        } catch (error) {
            this.botState = 'error';
            this.error = error instanceof Error ? error.message : 'Bot login failed';
            logger.error(`Discord bot login failed: ${this.error}`);
            this.emit();
        }
    }

    private async startStreamer(token: string): Promise<void> {
        const ok = await initializeStreamer(token);
        const status = getStreamerStatus();
        this.streamerState = ok ? 'online' : 'error';
        this.streamerTag = status.tag;
        if (!ok) {
            this.error = 'Streamer login failed. Check the user token.';
        }
        this.emit();
    }

    private async registerCommands(guildId: string): Promise<void> {
        if (!this.client?.user) return;
        const { botToken } = this.settings.getDiscordTokens();
        if (!botToken) return;

        const commands = [
            new SlashCommandBuilder()
                .setName('stream')
                .setDescription('Stream a channel')
                .addStringOption(option =>
                    option
                        .setName('channel')
                        .setDescription('IPTV channel or an on-demand media channel')
                        .setAutocomplete(true)
                        .setRequired(true)
                ),
            new SlashCommandBuilder()
                .setName('yt')
                .setDescription('Find and play a live YouTube stream')
                .addStringOption(option => option.setName('search').setDescription('Channel, creator, or gaming topic').setRequired(true)),
            new SlashCommandBuilder()
                .setName('twitch')
                .setDescription('Play a Twitch channel by username')
                .addStringOption(option => option.setName('username').setDescription('Twitch channel username').setRequired(true)),
            new SlashCommandBuilder().setName('ytfav').setDescription('Browse your saved YouTube channels'),
            new SlashCommandBuilder().setName('twfav').setDescription('Play one of your saved Twitch channels'),
            new SlashCommandBuilder()
                .setName('media')
                .setDescription('Browse and play your on-demand media libraries')
                .addSubcommand(subcommand => subcommand.setName('browse').setDescription('Browse configured media libraries'))
                .addSubcommand(subcommand =>
                    subcommand
                        .setName('search')
                        .setDescription('Search all enabled media libraries')
                        .addStringOption(option =>
                            option.setName('query').setDescription('Movie, show, or episode title').setRequired(true)
                        )
                )
                .addSubcommand(subcommand => subcommand.setName('queue').setDescription('View the on-demand playback queue'))
                .addSubcommand(subcommand => subcommand.setName('history').setDescription('View recently played on-demand media')),
            new SlashCommandBuilder().setName('stop').setDescription('Stop the current stream'),
            new SlashCommandBuilder()
                .setName('channels')
                .setDescription('List available channels')
                .addStringOption(option => option.setName('page').setDescription('Page number or "all"')),
            new SlashCommandBuilder()
                .setName('programme')
                .setDescription('Show the programme guide for a channel')
                .addStringOption(option =>
                    option.setName('channel').setDescription('Channel name').setAutocomplete(true)
                ),
            new SlashCommandBuilder()
                .setName('refresh')
                .setDescription('Refresh IPTV data')
                .addStringOption(option =>
                    option
                        .setName('type')
                        .setDescription('What to refresh')
                        .setRequired(true)
                        .addChoices(
                            { name: 'all', value: 'all' },
                            { name: 'channels', value: 'channels' },
                            { name: 'programme', value: 'programme' }
                        )
                ),
        ].map(command => command.toJSON());

        const rest = new REST({ version: '10' }).setToken(botToken);
        await rest.put(Routes.applicationGuildCommands(this.client.user.id, guildId), { body: commands });
    }

    private async handleInteraction(interaction: Interaction): Promise<void> {
        if (interaction.isAutocomplete()) {
            await this.handleAutocomplete(interaction);
            return;
        }
        if (interaction.isStringSelectMenu()) {
            if (!this.canUse(interaction)) {
                await interaction.reply({ content: 'You do not have permission to use this command.', flags: MessageFlags.Ephemeral });
                return;
            }
            if (interaction.customId === 'platform_stream_select') {
                await this.handlePlatformStreamSelection(interaction);
                return;
            }
            if (interaction.customId === 'youtube_video_select') {
                await this.handleYouTubeVideoSelection(interaction);
                return;
            }
            await this.handleMediaSelection(interaction);
            return;
        }
        if (interaction.isButton()) {
            await this.handleButton(interaction);
            return;
        }
        if (!interaction.isChatInputCommand()) {
            return;
        }

        if (!this.canUse(interaction)) {
            await interaction.reply({
                content: 'You do not have permission to use this command.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        if (['yt', 'twitch', 'ytfav', 'twfav'].includes(interaction.commandName)) {
            await this.handleExternalPlay(interaction);
            return;
        }

        switch (interaction.commandName) {
            case 'stream':
                await this.handleStream(interaction);
                break;
            case 'media':
                await this.handleMedia(interaction);
                break;
            case 'stop':
                await this.handleStop(interaction);
                break;
            case 'channels':
                await this.handleChannels(interaction);
                break;
            case 'programme':
                await this.handleProgramme(interaction);
                break;
            case 'refresh':
                await this.handleRefresh(interaction);
                break;
            default:
                break;
        }
    }

    private async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
        if (!this.canUse(interaction)) {
            await interaction.respond([]);
            return;
        }

        const focused = interaction.options.getFocused().toLowerCase();
        const mediaChannels = this.playback.getMediaChannels();
        const rows = listVisibleChannels(this.db, 1000);
        const byName = rows.filter(channel => channel.name.toLowerCase().includes(focused));
        const byGroup = rows.filter(
            channel =>
                !channel.name.toLowerCase().includes(focused) &&
                Boolean(channel.groupTitle?.toLowerCase().includes(focused)) &&
                focused.length > 0
        );
        const choices = [...byName, ...byGroup].slice(0, 25).map(channel => ({
            name: formatChannelLabel(channel.name, channel.groupTitle),
            value: channelRef(channel.id),
        }));

        const mediaChoices = mediaChannels
            .filter(channel => channel.name.toLowerCase().includes(focused))
            .map(channel => ({
                name: channel.name.slice(0, 100),
                value: channel.name.slice(0, 100),
            }));
        choices.unshift(...mediaChoices);

        await interaction.respond(choices.slice(0, 25));
    }

    private async handleStream(interaction: ChatInputCommandInteraction): Promise<void> {
        const channelRefValue = interaction.options.getString('channel', true);
        const member = interaction.member as GuildMember | null;
        const voiceChannel = member?.voice.channel;
        if (!voiceChannel || !interaction.guildId) {
            await interaction.reply({
                content: 'Join a voice channel first.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const mediaChannel = this.playback
            .getMediaChannels()
            .find(channel => channel.name.toLowerCase() === channelRefValue.toLowerCase());

        if (mediaChannel?.sourceId != null) {
            const result = await this.playback.startPlaceholder(mediaChannel.sourceId, {
                guildId: interaction.guildId,
                voiceChannelId: voiceChannel.id,
            });
            await interaction.editReply(result.message);
            return;
        }

        const channel = findVisibleChannelByRef(this.db, channelRefValue);
        if (!channel) {
            await interaction.editReply('Channel not found or not visible.');
            return;
        }

        const result = await this.playback.playIptv(
            {
                id: channel.id,
                name: channel.name,
                tvgId: channel.tvgId,
                logo: channel.logo,
                group: channel.groupTitle,
                url: channel.streamUrl,
            },
            { guildId: interaction.guildId, voiceChannelId: voiceChannel.id }
        );
        await interaction.editReply(result.message);
    }

    async resolvePlatformVoiceChannel(guildId: string, platform: 'youtube' | 'twitch'): Promise<{ id: string; name: string }> {
        const client = this.client;
        if (!client?.isReady()) throw new Error('Discord bot is offline.');
        let guild = client.guilds.cache.get(guildId);
        if (!guild) {
            try { guild = await client.guilds.fetch(guildId); }
            catch { throw new Error('The Discord server is not available to the bot.'); }
        }
        const channel = await this.findPlatformVoiceChannel(guild as NonNullable<ChatInputCommandInteraction['guild']>, platform);
        return { id: channel.id, name: channel.name };
    }

    private async findPlatformVoiceChannel(
        guild: NonNullable<ChatInputCommandInteraction['guild']>,
        platform: 'youtube' | 'twitch'
    ) {
        const channels = await guild.channels.fetch();
        const categoryName = 'Platform Streams';
        const destinationName = platform === 'youtube' ? 'YouTube Stream' : 'Twitch Streams';
        const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/[\\s_-]+/g, '');
        const category = channels.find(channel =>
            channel?.type === ChannelType.GuildCategory &&
            normalize(channel.name) === normalize(categoryName)
        );
        if (!category) {
            throw new Error(`The “${categoryName}” category was not found. Check its name and make sure it is a category channel.`);
        }
        const matches = channels.filter(channel =>
            channel?.type === ChannelType.GuildVoice &&
            channel.parentId === category.id &&
            normalize(channel.name) === normalize(destinationName)
        );
        if (matches.size !== 1) {
            throw new Error(matches.size === 0
                ? `The “${destinationName}” voice channel was not found inside “${category.name}”. Make sure it is a voice channel directly under that category.`
                : `Found multiple “${destinationName}” voice channels inside “${category.name}”. Keep only one.`);
        }
        return matches.first()!;
    }

    private async handleExternalPlay(interaction: ChatInputCommandInteraction): Promise<void> {
        if (!interaction.guild) {
            await interaction.reply({ content: 'This command can only be used in a server.', flags: MessageFlags.Ephemeral });
            return;
        }
        const commandName = interaction.commandName;
        const platform = commandName === 'yt' ? 'youtube'
            : commandName === 'twitch' ? 'twitch' : null;
        const favoritePlatform = commandName === 'ytfav' ? 'youtube'
            : commandName === 'twfav' ? 'twitch' : null;
        const favoritesRequest = favoritePlatform !== null;
        const destinations = await Promise.all((['youtube', 'twitch'] as const).map(async item => {
            try { return [item, { channel: await this.findPlatformVoiceChannel(interaction.guild!, item), error: null }] as const; }
            catch (error) {
                return [item, { channel: null, error: error instanceof Error ? error.message : String(error) }] as const;
            }
        }));
        const destinationMap = new Map(destinations.map(([item, result]) => [item, result.channel] as const));
        const destinationErrors = new Map(destinations.map(([item, result]) => [item, result.error] as const));
        const invokingPlatform = destinations.find(([, result]) => result.channel?.id === interaction.channelId)?.[0] ?? null;
        const selectedPlatform = platform ?? favoritePlatform ?? invokingPlatform;
        if (!selectedPlatform) {
            await interaction.reply({
                content: 'Use /yt or /ytfav in YouTube Stream chat, or /twitch or /twfav in Twitch Streams chat.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const destination = destinationMap.get(selectedPlatform);
        if (!destination) {
            const detail = destinationErrors.get(selectedPlatform);
            await interaction.reply({
                content: `The ${selectedPlatform === 'youtube' ? 'YouTube' : 'Twitch'} destination is not ready: ${detail ?? 'the voice channel could not be found.'}`,
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        if (interaction.channelId !== destination.id) {
            await interaction.reply({
                content: selectedPlatform === 'youtube'
                    ? 'YouTube playback commands can only be used in the **YouTube Stream** voice-channel chat.'
                    : 'Twitch playback commands can only be used in the **Twitch Streams** voice-channel chat.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        if (favoritesRequest) {
            const favorites = this.settings.getDiscord().favorites.filter(item => item.enabled && item.platform === selectedPlatform);
            if (!favorites.length) {
                await interaction.reply({ content: `No enabled ${selectedPlatform === 'youtube' ? 'YouTube' : 'Twitch'} favorites are saved in WebUI → Discord Settings.`, flags: MessageFlags.Ephemeral });
                return;
            }
            const menu = new StringSelectMenuBuilder()
                .setCustomId('platform_stream_select')
                .setPlaceholder(`Choose a saved ${selectedPlatform} channel`)
                .addOptions(favorites.slice(0, 25).map(item => ({
                    label: item.name.slice(0, 100),
                    description: `${item.platform.toUpperCase()} favorite`,
                    value: `favorite|${item.id}`,
                })));
            await interaction.reply({
                content: `Saved ${selectedPlatform} channels — select one to play:`,
                components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        if (selectedPlatform === 'youtube' && !favoritesRequest) {
            const query = (commandName === 'yt' ? interaction.options.getString('search', true) : interaction.options.getString('query', true)).trim();
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            try {
                const results = await searchYouTubeLiveStreams(query);
                if (!results.length) {
                    await interaction.editReply('No currently live YouTube channels matched that search.');
                    return;
                }
                const token = randomUUID().replace(/-/g, '').slice(0, 12);
                this.platformSearchResults.set(token, results.slice(0, 25));
                while (this.platformSearchResults.size > 100) {
                    const oldest = this.platformSearchResults.keys().next().value;
                    if (oldest) this.platformSearchResults.delete(oldest);
                    else break;
                }
                const menu = new StringSelectMenuBuilder()
                    .setCustomId('platform_stream_select')
                    .setPlaceholder('Choose a live YouTube result')
                    .addOptions(results.slice(0, 25).map((item, index) => ({
                        label: item.channel.slice(0, 100),
                        description: item.title.slice(0, 100),
                        value: `result|${token}|${index}`,
                    })));
                await interaction.editReply({
                    content: `Live YouTube results for “${query.slice(0, 80)}”:`,
                    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
                });
            } catch (error) {
                await interaction.editReply(`YouTube search failed: ${error instanceof Error ? error.message : 'Unknown search error'}`);
            }
            return;
        }

        if (selectedPlatform === 'twitch' && !favoritesRequest) {
            let url: string;
            try { url = twitchChannelUrl(interaction.options.getString('username', true)); }
            catch (error) {
                await interaction.reply({ content: error instanceof Error ? error.message : 'Invalid Twitch username.', flags: MessageFlags.Ephemeral });
                return;
            }
            await this.playPlatformUrl(interaction, 'twitch', url, destination.id);
            return;
        }
    }

    private async showYouTubeChannelVideos(
        interaction: StringSelectMenuInteraction | ButtonInteraction,
        channelUrl: string,
        channelName: string,
        offset: number
    ): Promise<void> {
        try {
            const page = await listYouTubeChannelVideos(channelUrl, offset, 25);
            if (!page.videos.length) {
                await interaction.editReply({ content: 'No uploaded videos were found for this YouTube channel.', components: [] });
                return;
            }
            const token = [...this.youtubeVideoLists.entries()].find(([, value]) =>
                value.channelUrl === channelUrl && value.channelName === channelName
            )?.[0] ?? Math.random().toString(36).slice(2, 10);
            this.youtubeVideoLists.set(token, { channelUrl, channelName, total: page.total });
            // Keep this short-lived cache bounded; each page button carries only its opaque token.
            while (this.youtubeVideoLists.size > 100) {
                const oldest = this.youtubeVideoLists.keys().next().value;
                if (oldest) this.youtubeVideoLists.delete(oldest);
                else break;
            }
            const menu = new StringSelectMenuBuilder()
                .setCustomId('youtube_video_select')
                .setPlaceholder('Choose a video to play')
                .addOptions(page.videos.slice(0, 25).map(video => {
                    const date = video.uploadDate && /^\d{8}$/.test(video.uploadDate)
                        ? `${video.uploadDate.slice(0, 4)}-${video.uploadDate.slice(4, 6)}-${video.uploadDate.slice(6, 8)}`
                        : 'Upload date unavailable';
                    const duration = video.duration == null ? '' : ` · ${Math.floor(video.duration / 60)} min`;
                    return {
                        label: video.title.slice(0, 100),
                        description: `${date}${duration}`.slice(0, 100),
                        value: video.id.slice(0, 100),
                    };
                }));
            const components: Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> = [
                new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
            ];
            if (offset > 0 || (page.total !== null && offset + page.videos.length < page.total) || page.videos.length === 25) {
                components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`yt_videos_page|${token}|${Math.max(0, offset - 25)}`)
                        .setLabel('Previous')
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(offset <= 0),
                    new ButtonBuilder()
                        .setCustomId(`yt_videos_page|${token}|${offset + 25}`)
                        .setLabel('Next')
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(page.videos.length < 25 || (page.total !== null && offset + 25 >= page.total)),
                ));
            }
            const totalLabel = page.total === null ? '' : ` · ${page.total} uploads`;
            await interaction.editReply({
                content: `**${channelName}** — newest uploads first · Page ${Math.floor(offset / 25) + 1}${totalLabel}:`,
                components,
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Could not list this YouTube channel.';
            logger.warn(`YouTube channel listing failed: ${message}`);
            await interaction.editReply({ content: `Could not load videos from that YouTube channel: ${message.slice(0, 650)}`, components: [] });
        }
    }

    private async handleYouTubeVideoSelection(interaction: StringSelectMenuInteraction): Promise<void> {
        const videoId = interaction.values[0] ?? '';
        if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
            await interaction.reply({ content: 'That YouTube video selection is invalid.', flags: MessageFlags.Ephemeral });
            return;
        }
        if (!interaction.guild) {
            await interaction.reply({ content: 'This selection is only available in a server.', flags: MessageFlags.Ephemeral });
            return;
        }
        try {
            const destination = await this.findPlatformVoiceChannel(interaction.guild, 'youtube');
            if (interaction.channelId !== destination.id) {
                await interaction.reply({ content: 'YouTube videos must be selected in the YouTube Stream voice-channel chat.', flags: MessageFlags.Ephemeral });
                return;
            }
            await interaction.deferUpdate();
            await interaction.editReply('Preparing the selected YouTube video…');
            const resolved = await resolveExternalMedia(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`);
            const result = await this.playback.playExternal(
                resolved.title,
                resolved.url,
                { guildId: interaction.guildId!, voiceChannelId: destination.id },
                resolved.temporaryDirectory ? () => cleanupExternalMedia(resolved.temporaryDirectory) : undefined,
                'youtube',
                resolved.brandingUrl
            );
            if (!result.ok) await cleanupExternalMedia(resolved.temporaryDirectory);
            await interaction.editReply(result.message);
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Could not play the selected YouTube video.';
            logger.warn(`YouTube video playback failed: ${message}`);
            const response = `Could not play that YouTube video: ${message.slice(0, 650)}`;
            if (interaction.deferred || interaction.replied) await interaction.editReply(response);
            else await interaction.reply({ content: response, flags: MessageFlags.Ephemeral });
        }
    }

    private async handlePlatformStreamSelection(interaction: StringSelectMenuInteraction): Promise<void> {
        const value = interaction.values[0] ?? '';
        let platform: 'youtube' | 'twitch';
        let url = '';
        if (value.startsWith('favorite|')) {
            const id = value.slice('favorite|'.length);
            const favorite = this.settings.getDiscord().favorites.find(item => item.id === id && item.enabled);
            if (!favorite) {
                await interaction.reply({ content: 'That favorite is no longer available. Refresh the favorites list.', flags: MessageFlags.Ephemeral });
                return;
            }
            platform = favorite.platform;
            url = favorite.url;
            if (platform === 'youtube') {
                await interaction.deferUpdate();
                await this.showYouTubeChannelVideos(interaction, url, favorite.name, 0);
                return;
            }
        } else if (value.startsWith('result|')) {
            const [, token = '', indexPart = ''] = value.split('|');
            const index = Number.parseInt(indexPart, 10);
            const result = this.platformSearchResults.get(token)?.[index];
            if (!result || !Number.isSafeInteger(index) || index < 0) {
                await interaction.reply({ content: 'That YouTube search has expired. Run /yt again.', flags: MessageFlags.Ephemeral });
                return;
            }
            platform = 'youtube';
            url = result.url;
        } else {
            await interaction.reply({ content: 'That stream selection is invalid.', flags: MessageFlags.Ephemeral });
            return;
        }
        if (!interaction.guild) {
            await interaction.reply({ content: 'This selection is only available in a server.', flags: MessageFlags.Ephemeral });
            return;
        }
        try {
            const destination = await this.findPlatformVoiceChannel(interaction.guild, platform);
            if (interaction.channelId !== destination.id) {
                await interaction.reply({ content: 'This selection must be used in its matching platform voice-channel chat.', flags: MessageFlags.Ephemeral });
                return;
            }
            await interaction.deferUpdate();
            await this.playPlatformUrl(interaction, platform, url, destination.id, true);
        } catch (error) {
            await interaction.reply({ content: error instanceof Error ? error.message : 'The platform voice channel is unavailable.', flags: MessageFlags.Ephemeral });
        }
    }

    private async playPlatformUrl(
        interaction: ChatInputCommandInteraction | StringSelectMenuInteraction,
        platform: 'youtube' | 'twitch',
        url: string,
        voiceChannelId: string,
        update = false
    ): Promise<void> {
        if (!interaction.guildId) return;
        let resolved: Awaited<ReturnType<typeof resolveExternalMedia>> | null = null;
        try {
            if (update) await interaction.editReply('Checking the selected livestream…');
            else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            resolved = await resolveLiveFavorite(platform, url);
            if (!resolved.live) throw new Error('That channel does not have an active livestream right now.');
            const result = await this.playback.playExternal(
                resolved.title,
                resolved.url,
                { guildId: interaction.guildId, voiceChannelId },
                resolved.temporaryDirectory ? () => cleanupExternalMedia(resolved!.temporaryDirectory) : undefined,
                platform,
                resolved.brandingUrl
            );
            if (!result.ok) {
                await cleanupExternalMedia(resolved.temporaryDirectory);
                await interaction.editReply(result.message);
                return;
            }
            await interaction.editReply(result.message);
        } catch (error) {
            if (resolved?.temporaryDirectory) await cleanupExternalMedia(resolved.temporaryDirectory).catch(() => undefined);
            const message = error instanceof Error ? error.message : `Could not play this ${platform} channel.`;
            const isOffline = platform === 'twitch' && /not currently live|not live right now|channel is offline|stream is offline/i.test(message);
            if (isOffline) {
                logger.info(`Twitch favorite is offline: ${url}`);
                await interaction.editReply('That Twitch channel is currently offline. Try again when it goes live.');
                return;
            }
            logger.warn(`${platform} playback failed: ${message}`);
            await interaction.editReply(`Could not play that ${platform} channel: ${message.slice(0, 650)}`);
        }
    }

    private async handleMedia(interaction: ChatInputCommandInteraction): Promise<void> {
        const subcommand = interaction.options.getSubcommand();
        if (subcommand === 'queue') {
            const queue = this.media.getQueue();
            await interaction.reply({
                content: queue.length
                    ? queue.slice(0, 15).map((item, index) => `${index + 1}. **${item.title}** — ${item.sourceName} (${item.status})`).join('\n')
                    : 'The on-demand queue is empty.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        if (subcommand === 'history') {
            const history = await this.media.getHistoryWithNext(15);
            await interaction.reply({
                content: history.length
                    ? history.map((item, index) => `${index + 1}. **${item.title}** — ${item.sourceName}${item.completed ? ' (completed)' : ` (${Math.floor(item.positionMs / 60000)} min saved)`}`).join('\n')
                    : 'No on-demand playback history is available.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (subcommand === 'browse') {
            const sources = this.media.getSources().filter(source => source.enabled);
            if (!sources.length) {
                await interaction.editReply('No enabled Plex, Jellyfin, or Emby sources are configured.');
                return;
            }
            const menu = new StringSelectMenuBuilder()
                .setCustomId('media_source_select')
                .setPlaceholder('Choose a media server')
                .addOptions(sources.slice(0, 25).map(source => ({
                    label: source.name.slice(0, 100),
                    description: `${source.kind.toUpperCase()} · ${source.connected ? 'Connected' : 'Offline'}`.slice(0, 100),
                    value: String(source.id),
                })));
            await interaction.editReply({ content: 'Choose a media server to browse:', components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)] });
            return;
        }
        const query = interaction.options.getString('query', true).trim();
        if (query.length < 2) {
            await interaction.editReply('Enter at least two characters to search.');
            return;
        }
        const sources = this.media.getSources().filter(source => source.enabled && source.connected);
        const results = (await Promise.all(sources.map(async source => {
            try { return await this.media.search(source.id, query); }
            catch (error) {
                logger.warn(`Discord media search failed for ${source.name}: ${error instanceof Error ? error.message : String(error)}`);
                return [];
            }
        }))).flat().slice(0, 25);
        await this.showMediaItems(interaction, results, `Search results for “${query}”`);
    }

    private async showMediaItems(
        interaction: ChatInputCommandInteraction | StringSelectMenuInteraction | ButtonInteraction,
        items: Array<{ sourceId: number; itemId: string; type: string; title: string; year: number | null; showTitle: string | null }>,
        heading: string,
        navigation?: { kind: 'library' | 'children'; sourceId: number; key: string; offset: number; total: number }
    ): Promise<void> {
        if (!items.length) {
            const message = 'No matching media was found in the enabled libraries.';
            if (interaction.deferred || interaction.replied) await interaction.editReply({ content: message, components: [] });
            else await interaction.reply({ content: message, flags: MessageFlags.Ephemeral });
            return;
        }
        const options = items.slice(0, 25).map(item => {
            const source = this.media.getSource(item.sourceId);
            return {
                label: item.title.slice(0, 100),
                description: `${source?.name ?? 'Media'} · ${item.type}${item.year ? ` · ${item.year}` : ''}`.slice(0, 100),
                value: `${item.sourceId}|${item.itemId}`.slice(0, 100),
            };
        });
        const menu = new StringSelectMenuBuilder().setCustomId('media_item_select').setPlaceholder('Select a movie or show').addOptions(options);
        const components: Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> = [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)];
        if (navigation) {
            const page = Math.floor(navigation.offset / 25) + 1;
            const pages = Math.max(1, Math.ceil(navigation.total / 25));
            components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder().setCustomId(`media_page|${navigation.kind}|${navigation.sourceId}|${encodeURIComponent(navigation.key)}|${Math.max(0, navigation.offset - 25)}`).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(navigation.offset <= 0),
                new ButtonBuilder().setCustomId(`media_page|${navigation.kind}|${navigation.sourceId}|${encodeURIComponent(navigation.key)}|${navigation.offset + 25}`).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(navigation.offset + 25 >= navigation.total),
            ));
            heading += ` · Page ${page} of ${pages} · ${navigation.total} items`;
        }
        const payload = { content: heading, components };
        if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
        else await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
    }

    private async handleMediaSelection(interaction: StringSelectMenuInteraction): Promise<void> {
        await interaction.deferUpdate();
        const selectedValue = interaction.values[0];
        if (!selectedValue) {
            await interaction.editReply({ content: 'That selection is no longer available. Please open /media again.', components: [] });
            return;
        }
        const [sourcePart = '', ...itemParts] = selectedValue.split('|');
        if (interaction.customId === 'media_source_select') {
            const sourceId = Number.parseInt(sourcePart, 10);
            if (!Number.isSafeInteger(sourceId) || sourceId <= 0) {
                await interaction.editReply({ content: 'The selected media source is invalid.', components: [] });
                return;
            }
            const libraries = this.media.getLibraries(sourceId).filter(library => library.enabled);
            if (!libraries.length) {
                await interaction.editReply({ content: 'This server has no enabled libraries.', components: [] });
                return;
            }
            const menu = new StringSelectMenuBuilder().setCustomId(`media_library_select|${sourceId}`)
                .setPlaceholder('Choose a library')
                .addOptions(libraries.slice(0, 25).map(library => ({
                    label: library.title.slice(0, 100),
                    description: library.type,
                    value: library.key.slice(0, 100),
                })));
            await interaction.editReply({ content: 'Choose a library:', components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)] });
            return;
        }
        if (interaction.customId.startsWith('media_library_select|')) {
            const sourcePart = interaction.customId.split('|')[1];
            const sourceId = Number.parseInt(sourcePart ?? '', 10);
            const libraryKey = interaction.values[0];
            if (!Number.isSafeInteger(sourceId) || sourceId <= 0 || !libraryKey) {
                await interaction.editReply({ content: 'The selected library is invalid.', components: [] });
                return;
            }
            const page = await this.media.getLibraryItems(sourceId, libraryKey, 0, 25);
            await this.showMediaItems(
                interaction,
                page.items,
                `${this.media.getSource(sourceId)?.name ?? 'Media'} · ${libraryKey}`,
                { kind: 'library', sourceId, key: libraryKey, offset: 0, total: page.total }
            );
            return;
        }
        if (interaction.customId === 'media_item_select') {
            const sourceId = Number.parseInt(sourcePart, 10);
            const itemId = itemParts.join('|');
            if (!Number.isSafeInteger(sourceId) || sourceId <= 0 || !itemId) {
                await interaction.editReply({ content: 'The selected media item is invalid.', components: [] });
                return;
            }
            const detail = await this.media.getItem(sourceId, itemId);
            if (detail.type === 'show' || detail.type === 'season') {
                const children = await this.media.getChildren(sourceId, itemId);
                const options = children.slice(0, 25).map(item => ({
                    label: item.title.slice(0, 100),
                    description: item.type === 'episode'
                        ? `Episode ${item.episodeNumber ?? ''}${item.durationMs ? ` · ${Math.round(item.durationMs / 60000)} min` : ''}`.slice(0, 100)
                        : item.type,
                    value: `${sourceId}|${item.itemId}`.slice(0, 100),
                }));
                if (!options.length) {
                    await interaction.editReply({ content: 'No seasons or episodes are available for this selection.', components: [] });
                    return;
                }
                const menu = new StringSelectMenuBuilder().setCustomId('media_item_select').setPlaceholder('Choose a season or episode').addOptions(options);
                const childRows: Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> = [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)];
                if (children.length > 25) childRows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder().setCustomId(`media_page|children|${sourceId}|${encodeURIComponent(itemId)}|0`).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(true),
                    new ButtonBuilder().setCustomId(`media_page|children|${sourceId}|${encodeURIComponent(itemId)}|25`).setLabel('Next').setStyle(ButtonStyle.Secondary),
                ));
                await interaction.editReply({ content: `${detail.title} — choose what to open: · Page 1 of ${Math.ceil(children.length / 25)} · ${children.length} items`, components: childRows });
                return;
            }
            const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder().setCustomId(`media_play|${sourceId}|${itemId}`).setLabel('Play Now').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId(`media_queue|${sourceId}|${itemId}`).setLabel('Add to Queue').setStyle(ButtonStyle.Primary)
            );
            await interaction.editReply({ content: `**${detail.title}**${detail.year ? ` (${detail.year})` : ''}\n${detail.summary?.slice(0, 700) ?? ''}`, components: [row] });
        }
    }

    private async handleStop(interaction: ChatInputCommandInteraction): Promise<void> {
        const result = await this.playback.stop();
        await interaction.reply({ content: result.message, flags: MessageFlags.Ephemeral });
    }

    private async handleChannels(interaction: ChatInputCommandInteraction): Promise<void> {
        const pageOption = interaction.options.getString('page');
        const page = pageOption === 'all' ? 1 : Math.max(1, Number.parseInt(pageOption ?? '1', 10) || 1);
        const { pageItems, total, totalPages, safePage } = this.buildChannelsPage(page);

        const embed = new EmbedBuilder()
            .setTitle('Channels')
            .setColor('#5865f2')
            .setDescription(
                pageItems.length > 0
                    ? pageItems
                          .map(item => `- ${item.label}${item.kind === 'media' ? ' (on demand)' : ''}`)
                          .join('\n')
                    : 'No visible channels. Add and select channels in the WebUI.'
            )
            .setFooter({ text: `Page ${safePage} of ${totalPages} | ${total} channels` });

        await interaction.reply({
            embeds: [embed],
            components: this.channelButtons(pageItems, safePage, totalPages),
            flags: MessageFlags.Ephemeral,
        });
    }

    private buildChannelsPage(page: number): {
        pageItems: ChannelPageItem[];
        total: number;
        totalPages: number;
        safePage: number;
    } {
        const media = this.playback.getMediaChannels().map(channel => ({
            kind: 'media' as const,
            sourceId: channel.sourceId ?? 0,
            label: channel.name,
        }));
        const iptv = listVisibleChannels(this.db, 5000).map(channel => ({
            kind: 'iptv' as const,
            id: channel.id,
            label: formatChannelLabel(channel.name, channel.groupTitle),
        }));
        const all = [...media, ...iptv];
        const total = all.length;
        const totalPages = Math.max(1, Math.ceil(total / COMMANDS_PER_PAGE));
        const safePage = Math.min(page, totalPages);
        const start = (safePage - 1) * COMMANDS_PER_PAGE;
        return {
            pageItems: all.slice(start, start + COMMANDS_PER_PAGE),
            total,
            totalPages,
            safePage,
        };
    }

    private channelButtons(
        pageItems: ChannelPageItem[],
        safePage: number,
        totalPages: number
    ): ActionRowBuilder<ButtonBuilder>[] {
        const components: ActionRowBuilder<ButtonBuilder>[] = [];
        for (let index = 0; index < pageItems.length; index += 5) {
            const row = new ActionRowBuilder<ButtonBuilder>();
            for (const item of pageItems.slice(index, index + 5)) {
                row.addComponents(
                    new ButtonBuilder()
                        .setCustomId(
                            item.kind === 'media'
                                ? `play_media_${item.sourceId}`
                                : `play_channel_${item.id}`
                        )
                        .setLabel(item.label.slice(0, 80))
                        .setStyle(item.kind === 'media' ? ButtonStyle.Secondary : ButtonStyle.Primary)
                );
            }
            components.push(row);
        }

        if (totalPages > 1) {
            components.push(
                new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`channels_prev_${safePage}`)
                        .setLabel('Previous')
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(safePage <= 1),
                    new ButtonBuilder()
                        .setCustomId(`channels_next_${safePage}`)
                        .setLabel('Next')
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(safePage >= totalPages)
                )
            );
        }

        return components;
    }

    private async handleProgramme(interaction: ChatInputCommandInteraction): Promise<void> {
        const channelRefValue = interaction.options.getString('channel');
        if (!channelRefValue) {
            await interaction.reply({
                content: 'Provide a channel name. Use /channels to see visible channels.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        const channel = findVisibleChannelByRef(this.db, channelRefValue);
        if (!channel?.tvgId) {
            await interaction.reply({
                content: 'Channel not found or has no guide.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const now = Math.floor(Date.now() / 1000);
        const rows = queryProgrammes(this.db, {
            start: now - 3600,
            end: now + 24 * 3600,
            channelTvgIds: [channel.tvgId],
        });
        const entries: ProgrammeEntry[] = rows.map(row => ({
            start: new Date(row.startTimestamp * 1000).toISOString(),
            stop: new Date(row.stopTimestamp * 1000).toISOString(),
            start_timestamp: row.startTimestamp,
            stop_timestamp: row.stopTimestamp,
            channel: row.channelTvgId,
            title: row.title,
            description: row.description,
            category: row.category,
            created_at: new Date(row.createdAt).toISOString(),
            subtitle: row.subtitle ?? undefined,
            episode_num: row.episodeNum ?? undefined,
            season: row.season ?? undefined,
            episode: row.episode ?? undefined,
            icon: row.icon ?? undefined,
            image: row.image ?? undefined,
            date: row.date ?? undefined,
            previously_shown: row.previouslyShown ?? undefined,
        }));

        const embeds = ProgrammeEmbedProcessor.generateProgrammeInfoEmbeds(channel.name, entries);
        if (embeds.length === 0) {
            await interaction.editReply('No upcoming programmes found for this channel.');
            return;
        }
        await interaction.editReply({ embeds: embeds.slice(0, 10) });
    }

    private async handleRefresh(interaction: ChatInputCommandInteraction): Promise<void> {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const count = await this.iptv.refreshAll(true);
        await interaction.editReply(`Refreshed ${count} source${count === 1 ? '' : 's'}.`);
    }

    private async handleButton(interaction: ButtonInteraction): Promise<void> {
        if (!this.canUse(interaction)) {
            await interaction.reply({
                content: 'You do not have permission to use this command.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        if (interaction.customId.startsWith('yt_videos_page|')) {
            await interaction.deferUpdate();
            const [, token = '', offsetPart = '0'] = interaction.customId.split('|');
            const saved = this.youtubeVideoLists.get(token);
            const offset = Number.parseInt(offsetPart, 10);
            if (!saved || !Number.isSafeInteger(offset) || offset < 0) {
                await interaction.editReply({ content: 'That YouTube page has expired. Run /ytfav again.', components: [] });
                return;
            }
            await this.showYouTubeChannelVideos(interaction, saved.channelUrl, saved.channelName, offset);
            return;
        }

        if (interaction.customId.startsWith('media_page|')) {
            await interaction.deferUpdate();
            const [, kind = '', sourcePart = '', keyPart = '', offsetPart = '0'] = interaction.customId.split('|');
            const sourceId = Number.parseInt(sourcePart, 10);
            const offset = Number.parseInt(offsetPart, 10);
            let key = '';
            try { key = decodeURIComponent(keyPart); } catch { key = ''; }
            if (!Number.isSafeInteger(sourceId) || sourceId <= 0 || !Number.isSafeInteger(offset) || offset < 0 || !key || !['library', 'children'].includes(kind)) {
                await interaction.editReply({ content: 'That page selection is invalid. Please reopen /media browse.', components: [] });
                return;
            }
            if (kind === 'library') {
                const page = await this.media.getLibraryItems(sourceId, key, offset, 25);
                await this.showMediaItems(interaction, page.items, `${this.media.getSource(sourceId)?.name ?? 'Media'} · ${key}`, { kind: 'library', sourceId, key, offset, total: page.total });
            } else {
                const children = await this.media.getChildren(sourceId, key);
                const pageItems = children.slice(offset, offset + 25);
                const options = pageItems.map(item => ({ label: item.title.slice(0, 100), description: item.type === 'episode' ? `Episode ${item.episodeNumber ?? ''}${item.durationMs ? ` · ${Math.round(item.durationMs / 60000)} min` : ''}`.slice(0, 100) : item.type, value: `${sourceId}|${item.itemId}`.slice(0, 100) }));
                const menu = new StringSelectMenuBuilder().setCustomId('media_item_select').setPlaceholder('Choose a season or episode').addOptions(options);
                const rows: Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> = [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)];
                rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder().setCustomId(`media_page|children|${sourceId}|${encodeURIComponent(key)}|${Math.max(0, offset - 25)}`).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(offset <= 0),
                    new ButtonBuilder().setCustomId(`media_page|children|${sourceId}|${encodeURIComponent(key)}|${offset + 25}`).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(offset + 25 >= children.length),
                ));
                await interaction.editReply({ content: `${(await this.media.getItem(sourceId, key)).title} — Page ${Math.floor(offset / 25) + 1} of ${Math.max(1, Math.ceil(children.length / 25))} · ${children.length} items`, components: rows });
            }
            return;
        }

        if (interaction.customId.startsWith('media_queue|')) {
            const [, sourcePart = '', ...itemParts] = interaction.customId.split('|');
            const sourceId = Number.parseInt(sourcePart, 10);
            const itemId = itemParts.join('|');
            await interaction.deferUpdate();
            if (!Number.isSafeInteger(sourceId) || sourceId <= 0 || !itemId) {
                await interaction.followUp({ content: 'This media selection is invalid. Please browse the library again.', flags: MessageFlags.Ephemeral });
                return;
            }
            try {
                const source = this.media.getSource(sourceId);
                if (!source) throw new Error('Media source is no longer configured.');
                await this.media.addToQueue(sourceId, itemId, source.defaultQuality as MediaQuality, 'off');
                await interaction.followUp({ content: 'Added to the on-demand queue.', flags: MessageFlags.Ephemeral });
            } catch (error) {
                await interaction.followUp({ content: error instanceof Error ? error.message : 'Could not queue this media.', flags: MessageFlags.Ephemeral });
            }
            return;
        }
        const member = interaction.member as GuildMember | null;
        const voiceChannel = member?.voice.channel;
        if (!voiceChannel || !interaction.guildId) {
            await interaction.reply({
                content: 'Join a voice channel first.',
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        if (interaction.customId.startsWith('media_play|') || interaction.customId.startsWith('media_queue|')) {
            const [, sourcePart = '', ...itemParts] = interaction.customId.split('|');
            const sourceId = Number.parseInt(sourcePart, 10);
            const itemId = itemParts.join('|');
            await interaction.deferUpdate();
            if (!Number.isSafeInteger(sourceId) || sourceId <= 0 || !itemId) {
                await interaction.followUp({ content: 'This media selection is invalid. Please browse the library again.', flags: MessageFlags.Ephemeral });
                return;
            }
            try {
                const source = this.media.getSource(sourceId);
                if (!source) throw new Error('Media source is no longer configured.');
                let result: { message: string; ok: boolean };
                result = await this.media.playNow(sourceId, itemId, source.defaultQuality as MediaQuality, 'off', {
                    guildId: interaction.guildId!,
                    voiceChannelId: voiceChannel.id,
                });
                await interaction.followUp({ content: result.message, flags: MessageFlags.Ephemeral });
            } catch (error) {
                await interaction.followUp({
                    content: error instanceof Error ? error.message : 'Could not process this media selection.',
                    flags: MessageFlags.Ephemeral,
                });
            }
            return;
        }

        if (interaction.customId === 'stop_stream') {
            await interaction.deferUpdate();
            const result = await this.playback.stop();
            await interaction.followUp({ content: result.message, flags: MessageFlags.Ephemeral });
            return;
        }

        if (interaction.customId.startsWith('play_media_')) {
            const sourceId = Number.parseInt(interaction.customId.replace('play_media_', ''), 10);
            await interaction.deferUpdate();
            const result = await this.playback.startPlaceholder(sourceId, {
                guildId: interaction.guildId,
                voiceChannelId: voiceChannel.id,
            });
            await interaction.followUp({ content: result.message, flags: MessageFlags.Ephemeral });
            return;
        }

        if (interaction.customId.startsWith('play_channel_')) {
            const id = Number.parseInt(interaction.customId.replace('play_channel_', ''), 10);
            const channel = listVisibleChannels(this.db, 5000).find(item => item.id === id);
            if (!channel) {
                await interaction.reply({ content: 'Channel not found.', flags: MessageFlags.Ephemeral });
                return;
            }
            await interaction.deferUpdate();
            const result = await this.playback.playIptv(
                {
                    id: channel.id,
                    name: channel.name,
                    tvgId: channel.tvgId,
                    logo: channel.logo,
                    group: channel.groupTitle,
                    url: channel.streamUrl,
                },
                { guildId: interaction.guildId, voiceChannelId: voiceChannel.id }
            );
            await interaction.followUp({ content: result.message, flags: MessageFlags.Ephemeral });
            return;
        }

        if (interaction.customId.startsWith('channels_prev_') || interaction.customId.startsWith('channels_next_')) {
            await interaction.deferUpdate();
            const current = Number.parseInt(interaction.customId.split('_').pop() ?? '1', 10);
            const next = interaction.customId.startsWith('channels_next_') ? current + 1 : Math.max(1, current - 1);
            const { pageItems, total, totalPages, safePage } = this.buildChannelsPage(next);
            const embed = new EmbedBuilder()
                .setTitle('Channels')
                .setColor('#5865f2')
                .setDescription(
                    pageItems
                        .map(item => `- ${item.label}${item.kind === 'media' ? ' (on demand)' : ''}`)
                        .join('\n') || 'No visible channels.'
                )
                .setFooter({ text: `Page ${safePage} of ${totalPages} | ${total} channels` });

            await interaction.editReply({
                embeds: [embed],
                components: this.channelButtons(pageItems, safePage, totalPages),
            });
        }
    }

    private canUse(interaction: { guildId: string | null; memberPermissions?: { has: (flag: bigint) => boolean } | null; member?: unknown }): boolean {
        if (!interaction.guildId) {
            return false;
        }
        if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
            return true;
        }
        const stored = getGuildSettings(this.db, interaction.guildId);
        if (!stored.enabled || stored.allowedRoleIds.length === 0) {
            return false;
        }
        return hasAllowedDiscordRole(interaction.member, stored.allowedRoleIds);
    }

    private readonly handlePlaybackAnnouncement = (state: PlaybackStateDto): void => {
        void this.syncVoiceChannelStatus(state);
        if (state.mode !== 'iptv' && state.mode !== 'media') {
            this.lastAnnouncedPlaybackKey = null;
            return;
        }
        // IPTV reconnects can refresh startedAt without creating a new channel session.
        // Use the selected channel as the session identity; stopping playback resets the guard.
        const key = state.mode === 'iptv'
            ? `iptv:${state.guildId ?? ''}:channel:${state.iptvChannelId ?? state.title ?? ''}`
            : `media:${state.guildId ?? ''}:${state.startedAt ?? ''}:${state.queueItemId ?? state.title ?? ''}`;
        if (key === this.lastAnnouncedPlaybackKey || this.pendingPlaybackAnnouncements.has(key)) {
            return;
        }
        this.pendingPlaybackAnnouncements.add(key);
        void this.announcePlaybackStart(state, key);
    };

    /**
     * Periodically removes only this bot's marked playback announcements after
     * eight hours. Scanning recent history also recovers after restarts.
     */
    private startAnnouncementMaintenance(): void {
        if (this.announcementCleanupTimer) clearInterval(this.announcementCleanupTimer);
        void this.cleanupPlaybackAnnouncements();
        this.announcementCleanupTimer = setInterval(() => {
            void this.cleanupPlaybackAnnouncements();
        }, 15 * 60 * 1000);
        this.announcementCleanupTimer.unref();
    }

    private async cleanupPlaybackAnnouncements(): Promise<void> {
        const client = this.client;
        if (!client?.isReady() || !client.user) return;
        const settings = this.settings.getStream();
        if (!settings.announcePlaybackStarts || !settings.announcementChannelId.trim()) return;

        // Also recognize the old marker during migration so previously sent
        // announcements can still be cleaned up. New announcements are
        // identified by their stable @everyone playback-start prefix.
        const legacyMarker = '||orbiscast-playback-start||';
        const cutoff = Date.now() - 8 * 60 * 60 * 1000;
        for (const guild of client.guilds.cache.values()) {
            const channel = await guild.channels.fetch(settings.announcementChannelId.trim()).catch(() => null);
            if (!channel || !channel.isTextBased() || !channel.isSendable()) continue;
            const messages = await channel.messages.fetch({ limit: 100 }).catch(() => null);
            if (!messages) continue;

            for (const message of messages.values()) {
                const isPlaybackAnnouncement =
                    message.content.startsWith('@everyone 📺 ') ||
                    message.content.startsWith('@everyone 🎬 ');
                const isLegacyMarkedAnnouncement = message.content.includes(legacyMarker);
                if (message.author.id !== client.user.id ||
                    (!isPlaybackAnnouncement && !isLegacyMarkedAnnouncement)) continue;
                if (message.createdTimestamp <= cutoff) {
                    await message.delete().catch(error => logger.debug(
                        `Could not delete expired OrbisCast announcement: ${error instanceof Error ? error.message : String(error)}`
                    ));
                }
            }

            // Maintenance only prunes expired announcements. Playback-start events
            // are the sole owner of new announcements; this timer must never ping.
        }
    }

    /**
     * Sets the Discord voice-channel status for the actual playback destination.
     * The channel name is never changed. A missing permission/API failure is
     * logged and does not interrupt playback.
     */
    private async syncVoiceChannelStatus(state: PlaybackStateDto): Promise<void> {
        const client = this.client;
        if (!client?.isReady()) return;

        const previous = this.voiceStatusChannelId;
        const active = (state.mode === 'iptv' || state.mode === 'media')
            ? state.voiceChannelId
            : null;

        if (previous && previous !== active) {
            await client.rest.put(`/channels/${previous}/voice-status`, { body: { status: '' } }).catch(error => {
                logger.debug(`Could not clear previous voice status: ${error instanceof Error ? error.message : String(error)}`);
            });
            this.voiceStatusChannelId = null;
        }
        if (!active) return;

        let categoryText = state.subtitle;
        let displayTitle = state.title;
        if (state.mode === 'iptv' && state.iptvChannelId != null) {
            const channelRow = getChannelById(this.db, state.iptvChannelId);
            if (channelRow?.tvgId) {
                const now = Math.floor(Date.now() / 1000);
                const programme = queryProgrammes(this.db, {
                    start: now,
                    end: now,
                    channelTvgIds: [channelRow.tvgId],
                }).find(item => item.startTimestamp <= now && item.stopTimestamp >= now);
                if (programme) {
                    categoryText = programme.category || categoryText;
                    displayTitle = programme.title;
                }
            }
        }
        const category = classifyPlaybackCategory(categoryText, state.title);
        const status = `${category}: ${displayTitle?.trim() || 'Live stream'}`.slice(0, 500);
        try {
            await client.rest.put(`/channels/${active}/voice-status`, { body: { status } });
            this.voiceStatusChannelId = active;
        } catch (error) {
            logger.warn(`Unable to set Discord voice-channel status for ${active}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Announces each newly started IPTV or on-demand stream in the configured
     * guild text channel. Mentions are deliberately limited to @everyone.
     */
    private async announcePlaybackStart(state: PlaybackStateDto, key: string): Promise<void> {
        try {
            const client = this.client;
            if (!client?.isReady() || !state.guildId) return;
            const streamSettings = this.settings.getStream();
            if (!streamSettings.announcePlaybackStarts) return;
            const channelId = streamSettings.announcementChannelId.trim();
            if (!channelId) {
                logger.warn('Playback announcements are enabled but no Discord text-channel ID is configured');
                return;
            }
            const guild = client.guilds.cache.get(state.guildId);
            if (!guild) return;
            const channel = await guild.channels.fetch(channelId).catch(() => null);
            if (!channel || !channel.isTextBased() || !channel.isSendable()) {
                logger.warn(`Cannot announce playback: configured channel ${channelId} is not a sendable text channel in guild ${guild.id}`);
                return;
            }
            const member = guild.members.me;
            if (!member) return;
            const permissions = channel.permissionsFor(member);
            if (!permissions?.has(PermissionFlagsBits.SendMessages) ||
                !permissions.has(PermissionFlagsBits.MentionEveryone)) {
                logger.warn(`Cannot announce playback in channel ${channel.id}: missing Send Messages or Mention Everyone permission`);
                return;
            }
            const title = state.title?.trim() || (state.mode === 'iptv' ? 'IPTV channel' : 'on-demand media');
            // Episode playback carries the parent series name in subtitle. Lead
            // with that series name in Discord so announcements never read only
            // "Episode 1"; keep the episode title as useful secondary detail.
            const seriesTitle = state.mode === 'media' ? state.subtitle?.trim() : null;
            const announcementTitle = seriesTitle || title;
            const lines = [state.mode === 'iptv'
                ? `@everyone 📺 **${title}** is now live.`
                : `@everyone 🎬 **${announcementTitle}** is now playing.`];
            if (seriesTitle && title && title !== seriesTitle) {
                lines.push(`**Episode:** ${title}`);
            }

            if (state.mode === 'iptv' && state.iptvChannelId != null) {
                const channelRow = getChannelById(this.db, state.iptvChannelId);
                if (channelRow?.tvgId) {
                    const now = Math.floor(Date.now() / 1000);
                    const programme = queryProgrammes(this.db, {
                        start: now,
                        end: now,
                        channelTvgIds: [channelRow.tvgId],
                    }).find(item => item.startTimestamp <= now && item.stopTimestamp >= now);
                    if (programme) {
                        lines.push(`**Now playing:** ${programme.title}`);
                        if (programme.category?.trim()) lines.push(`**Category:** ${programme.category.trim()}`);
                        if (programme.startTimestamp > 0) {
                            lines.push(`**Scheduled:** <t:${programme.startTimestamp}:F> (<t:${programme.startTimestamp}:R>)`);
                        }
                    }
                }
            }
            if (state.voiceChannelName) lines.push(`**Discord destination:** ${state.voiceChannelName}`);
            if (state.mode === 'iptv' && state.iptvChannelId != null) {
                const channelRow = getChannelById(this.db, state.iptvChannelId);
                let category = '';
                let matchupTitle = title;
                if (channelRow?.tvgId) {
                    const now = Math.floor(Date.now() / 1000);
                    const programme = queryProgrammes(this.db, {
                        start: now,
                        end: now,
                        channelTvgIds: [channelRow.tvgId],
                    }).find(item => item.startTimestamp <= now && item.stopTimestamp >= now);
                    if (programme) {
                        category = programme.category ?? '';
                        matchupTitle = programme.title || title;
                    }
                }
                const sport = resolveEspnSport(category, channelRow?.name ?? '', matchupTitle);
                if (sport) {
                    const odds = await fetchEspnOdds(sport, `${channelRow?.name ?? ''} ${matchupTitle}`);
                    lines.push('', '**Game lines:**');
                    lines.push(`**ATS / Spread:** ${odds?.spread || 'Not available'}`);
                    lines.push(`**Total / O-U:** ${odds?.total || 'Not available'}`);
                    lines.push(`**Moneyline:** ${odds?.moneyline || 'Not available'}`);
                    lines.push(`**Odds source:** ${odds?.source ?? 'No matching game odds returned'}`);
                }
            }

            // The announcement text itself identifies these bot messages for
            // expiry cleanup. Do not append a spoiler marker: Discord renders it
            // as a visible clickable box in some clients.
            await channel.send({
                content: lines.join('\n'),
                allowedMentions: { parse: ['everyone'] },
            });
            this.lastAnnouncedPlaybackKey = key;
        } catch (error) {
            logger.warn(`Playback start announcement failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.pendingPlaybackAnnouncements.delete(key);
        }
    }

    private emit(): void {
        this.events.emit('discord', this.getStatus());
    }
}

async function fetchDiscordIdentity(token: string, bot: boolean): Promise<{ id: string; tag: string }> {
    const response = await fetch('https://discord.com/api/v10/users/@me', {
        headers: { Authorization: bot ? `Bot ${token}` : token },
    });
    if (!response.ok) {
        throw new Error(`Discord rejected the ${bot ? 'bot' : 'user'} token (${response.status})`);
    }
    const user = (await response.json()) as {
        id: string;
        username: string;
        discriminator?: string;
        global_name?: string | null;
    };
    return {
        id: user.id,
        tag:
            user.global_name ||
            (user.discriminator && user.discriminator !== '0'
                ? `${user.username}#${user.discriminator}`
                : user.username),
    };
}
