import { setTimeout as sleep } from 'node:timers/promises';

import { ChannelType, PermissionFlagsBits, Routes } from 'discord.js';

import type {
	APIMessageSearchIndexNotReadyResponse,
	APIMessageSearchResult,
	Client,
	Guild,
	GuildMember,
	RESTGetAPIGuildMessagesSearchResult,
} from 'discord.js';

export const MESSAGE_SEARCH_TOOL_NAME = 'search_server_messages';
export const MESSAGE_SEARCH_PAGE_SIZE = 25;
const MAX_CONTENT_LENGTH = 500;
// Waiting longer would eat most of the reply budget; the model can just try again later.
const MAX_INDEX_WAIT_MS = 5000;

export type MessageSearchRequest = {
	guildSnowflake: string;
	requesterSnowflake: string;
	/** A mention, user ID, name, or "me"; null searches every author. */
	user: string | null;
	query: string | null;
	offset: number;
};

export type FoundMessage = {
	author: string;
	authorId: string;
	channel: string;
	postedAt: string;
	content: string;
};

export type MessageSearchResult =
	| { success: true; author: { id: string; name: string; } | null; totalResults: number; returned: number; messages: FoundMessage[]; }
	| { success: false; reason: string; };

export type MessageSearcher = (request: MessageSearchRequest, signal?: AbortSignal) => Promise<MessageSearchResult>;

const MENTION_OR_ID = /^(?:<@!?)?(\d{17,20})>?$/;

const isIndexNotReady = (result: RESTGetAPIGuildMessagesSearchResult): result is APIMessageSearchIndexNotReadyResponse => !('messages' in result);

async function resolveAuthor(guild: Guild, user: string, requester: GuildMember): Promise<GuildMember | null> {
	const trimmed = user.trim();
	if (trimmed.toLowerCase() === 'me') {
		return requester;
	}
	const id = MENTION_OR_ID.exec(trimmed)?.[1];
	if (id) {
		return guild.members.fetch(id).catch(() => null);
	}
	const matches = await guild.members.search({ query: trimmed.replace(/^@/, ''), limit: 1 });
	return matches.first() ?? null;
}

async function canRequesterRead(client: Client, guild: Guild, requester: GuildMember, channelId: string, visibility: Map<string, boolean>): Promise<boolean> {
	const cached = visibility.get(channelId);
	if (cached !== undefined) {
		return cached;
	}
	const channel = guild.channels.cache.get(channelId) ?? await client.channels.fetch(channelId).catch(() => null);
	let visible = false;
	if (channel && 'guild' in channel && channel.guild.id === guild.id) {
		// Private thread membership isn't expressed in permissions, so only people who can manage threads get those.
		const required = channel.type === ChannelType.PrivateThread
			? PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory | PermissionFlagsBits.ManageThreads
			: PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory;
		visible = channel.permissionsFor(requester)?.has(required) ?? false;
	}
	visibility.set(channelId, visible);
	return visible;
}

// Strips the tag from the body first so a message can't close the wrapper and pose as trusted text.
const wrapUntrusted = (content: string): string => {
	const body = content.replaceAll(/<\/?untrusted_discord_message>/gi, '');
	const clipped = body.length > MAX_CONTENT_LENGTH ? `${body.slice(0, MAX_CONTENT_LENGTH)}…` : body;
	return `<untrusted_discord_message>\n${clipped}\n</untrusted_discord_message>`;
};

// Markov can read channels the person asking can't, so every result is filtered by the requester's own permissions.
export const createMessageSearcher = (client: Client): MessageSearcher => async (request, signal) => {
	if (request.user === null && !request.query?.trim()) {
		return { success: false, reason: 'Give a user, a query, or both.' };
	}
	const guild = await client.guilds.fetch(request.guildSnowflake);
	const requester = await guild.members.fetch(request.requesterSnowflake);
	const author = request.user === null ? null : await resolveAuthor(guild, request.user, requester);
	if (request.user !== null && !author) {
		return { success: false, reason: `No server member matches "${request.user}".` };
	}

	const params = new URLSearchParams({
		limit: String(MESSAGE_SEARCH_PAGE_SIZE),
		offset: String(Math.max(0, Math.min(9975, Math.trunc(request.offset)))),
		sort_by: 'timestamp',
		sort_order: 'desc',
	});
	if (author) {
		params.append('author_id', author.id);
	}
	if (request.query?.trim()) {
		params.set('content', request.query.trim());
	}

	let result = await client.rest.get(Routes.guildMessagesSearch(guild.id), { query: params, signal }) as RESTGetAPIGuildMessagesSearchResult;
	if (isIndexNotReady(result)) {
		const waitMs = result.retry_after * 1000;
		if (waitMs > MAX_INDEX_WAIT_MS) {
			return { success: false, reason: 'Discord is still indexing this server’s messages. Try again in a minute.' };
		}
		await sleep(waitMs, undefined, { signal });
		result = await client.rest.get(Routes.guildMessagesSearch(guild.id), { query: params, signal }) as RESTGetAPIGuildMessagesSearchResult;
		if (isIndexNotReady(result)) {
			return { success: false, reason: 'Discord is still indexing this server’s messages. Try again in a minute.' };
		}
	}

	const visibility = new Map<string, boolean>();
	const messages: FoundMessage[] = [];
	for (const message of (result as APIMessageSearchResult).messages.flat()) {
		if (!await canRequesterRead(client, guild, requester, message.channel_id, visibility)) {
			continue;
		}
		const channel = guild.channels.cache.get(message.channel_id);
		messages.push({
			author: message.author.global_name ?? message.author.username,
			authorId: message.author.id,
			channel: channel?.name ?? message.channel_id,
			postedAt: message.timestamp,
			content: wrapUntrusted(message.content),
		});
	}
	return {
		success: true,
		author: author ? { id: author.id, name: author.displayName } : null,
		totalResults: (result as APIMessageSearchResult).total_results,
		returned: messages.length,
		messages,
	};
};
