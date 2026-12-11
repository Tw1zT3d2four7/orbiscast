/** Resolve an IPTV channel or programme label to its configured routing category. */
export function classifyPlaybackCategory(group: string | null, title: string | null): string {
    const value = `${group ?? ''} ${title ?? ''}`.toLowerCase();
    const categories: Array<[RegExp, string]> = [
        [/\bncaaf\b|\bcollege football\b/, 'NCAAF'],
        [/\bncaab\b|\bcollege basketball\b/, 'NCAAB'],
        [/\bwnba\b/, 'WNBA'],
        [/\batp\b/, 'ATP'],
        [/\bwta\b/, 'WTA'],
        [/\bnfl\b|american football/, 'NFL'],
        [/\bnba\b|basketball/, 'NBA'],
        [/\bnhl\b|hockey/, 'NHL'],
        [/\bmlb\b|baseball/, 'MLB'],
        [/\bepl\b|premier league|soccer|football league/, 'EPL'],
        [/\btennis\b/, 'Tennis'],
        [/\bgolf\b|\bcricket\b|\brugby\b|\bmma\b|\bmotorsport\b/, 'Other Sports'],
    ];
    return categories.find(([pattern]) => pattern.test(value))?.[1] ?? 'Live Stream';
}

/** Discord.js supplies cached GuildMember roles for some interactions, but raw API member payloads (notably component interactions) expose roles as string[]. Normalize both shapes so menu/button interactions retain the same authorization as slash commands. */
export function hasAllowedDiscordRole(member: unknown, allowedRoleIds: string[]): boolean {
    if (!member || !allowedRoleIds.length || typeof member !== 'object') return false;
    const roles = (member as { roles?: unknown }).roles;
    if (Array.isArray(roles)) {
        return roles.some(roleId => typeof roleId === 'string' && allowedRoleIds.includes(roleId));
    }
    if (roles && typeof roles === 'object') {
        const cache = (roles as { cache?: unknown }).cache;
        if (cache && typeof cache === 'object' && 'some' in cache && typeof (cache as { some?: unknown }).some === 'function') {
            return (cache as { some: (predicate: (role: { id: string }) => boolean) => boolean }).some(
                role => Boolean(role?.id && allowedRoleIds.includes(role.id))
            );
        }
    }
    return false;
}

