import { Next } from 'edumeet-common';
import { createModeratorMiddleware } from '../../../src/middlewares/moderatorMiddleware';
import { Peer, PeerContext } from '../../../src/Peer';
import { Permission } from '../../../src/common/authorization';
import Room from '../../../src/Room';

const SESSION_ID = 'sessionId';
const next = jest.fn as unknown as Next;

const makePeer = (overrides: Record<string, unknown> = {}) => {
	const peer = {
		id: 'peer',
		closed: false,
		permissions: [] as string[],
		hasPermission(p: string) {
			return (this.permissions as string[]).includes(p);
		},
	};

	return Object.assign(peer, overrides);
};

// A host able to present and moderate (can therefore delegate SHARE_* to others).
const makeHost = () => makePeer({
	id: 'host',
	permissions: [
		Permission.MODERATE_ROOM,
		Permission.SHARE_AUDIO,
		Permission.SHARE_VIDEO,
		Permission.SHARE_EXTRA_VIDEO,
	],
});

const buildContext = (peer: unknown, target: Peer, permissions: string[]) => {
	const room = {
		sessionId: SESSION_ID,
		peers: new Map<string, Peer>([ [ 'target', target ] ]),
	} as unknown as Room;

	const context = {
		peer,
		response: {},
		message: {
			method: 'moderator:setPermissions',
			data: {
				sessionId: SESSION_ID,
				updates: [ { peerId: 'target', permissions } ],
			},
		},
	} as unknown as PeerContext;

	return { room, context };
};

test('setPermissions() - host promotes an attendee to presenter (grants SHARE_*)', async () => {
	const host = makeHost();
	const target = makePeer({ id: 'target', permissions: [ Permission.SEND_CHAT ] }) as unknown as Peer;

	const { room, context } = buildContext(host, target, [
		Permission.SHARE_AUDIO,
		Permission.SHARE_VIDEO,
	]);

	await createModeratorMiddleware({ room })(context, next);

	expect(target.permissions).toEqual(
		expect.arrayContaining([ Permission.SHARE_AUDIO, Permission.SHARE_VIDEO ])
	);
	expect(context.handled).toBeTruthy();
});

test('setPermissions() - host demotes a presenter back to view-only (revokes SHARE_*)', async () => {
	const host = makeHost();
	const target = makePeer({ id: 'target', permissions: [ Permission.SHARE_AUDIO ] }) as unknown as Peer;

	// Empty update => remove the SHARE_AUDIO the host is allowed to manage.
	const { room, context } = buildContext(host, target, []);

	await createModeratorMiddleware({ room })(context, next);

	expect(target.permissions).not.toContain(Permission.SHARE_AUDIO);
});

test('setPermissions() - caller cannot grant a permission it does not itself hold', async () => {
	const host = makeHost(); // host has no SHARE_SCREEN
	const target = makePeer({ id: 'target', permissions: [] }) as unknown as Peer;

	const { room, context } = buildContext(host, target, [ Permission.SHARE_SCREEN ]);

	await createModeratorMiddleware({ room })(context, next);

	expect(target.permissions).not.toContain(Permission.SHARE_SCREEN);
});

test('setPermissions() - throws when caller lacks MODERATE_ROOM', async () => {
	const caller = makePeer({ id: 'attendee', permissions: [ Permission.SEND_CHAT ] });
	const target = makePeer({ id: 'target', permissions: [] }) as unknown as Peer;

	const { room, context } = buildContext(caller, target, [ Permission.SHARE_AUDIO ]);

	await expect(createModeratorMiddleware({ room })(context, next)).rejects.toThrow();
});

describe('clearChat / clearFiles', () => {
	const chat = (text: string) => ({ peerId: 'p', displayName: 'P', text, timestamp: 1 });
	const file = (name: string) => ({ peerId: 'p', displayName: 'P', magnetURI: `magnet:?xt=urn:btih:${name}`, timestamp: 1 });

	const buildRoom = () => {
		const breakoutA = { sessionId: 'a', chatHistory: [ chat('a') ], fileHistory: [ file('a') ] };
		const breakoutB = { sessionId: 'b', chatHistory: [ chat('b') ], fileHistory: [ file('b') ] };
		const room = {
			sessionId: SESSION_ID,
			chatHistory: [ chat('main') ],
			fileHistory: [ file('main') ],
			breakoutRooms: new Map([ [ 'a', breakoutA ], [ 'b', breakoutB ] ]),
			notifyPeers: jest.fn(),
		};

		return { room, breakoutA, breakoutB };
	};

	const send = async (room: unknown, peer: unknown, method: string, data: Record<string, unknown> = {}) => {
		const context = { peer, response: {}, message: { method, data } } as unknown as PeerContext;

		await createModeratorMiddleware({ room: room as Room })(context, next);

		return context;
	};

	test('clearChat empties the chat of the room and of every breakout room', async () => {
		const { room, breakoutA, breakoutB } = buildRoom();
		const context = await send(room, makePeer({ permissions: [ Permission.MODERATE_CHAT ] }), 'moderator:clearChat');

		expect(context.handled).toBeTruthy();
		expect(room.chatHistory).toEqual([]);
		expect(breakoutA.chatHistory).toEqual([]);
		expect(breakoutB.chatHistory).toEqual([]);
		expect(breakoutA.fileHistory).toHaveLength(1);
		expect(room.notifyPeers).toHaveBeenCalledWith('moderator:clearChat', {});
	});

	test('clearFiles empties the files of the room and of every breakout room', async () => {
		const { room, breakoutA, breakoutB } = buildRoom();
		const context = await send(room, makePeer({ permissions: [ Permission.MODERATE_FILES ] }), 'moderator:clearFiles');

		expect(context.handled).toBeTruthy();
		expect(room.fileHistory).toEqual([]);
		expect(breakoutA.fileHistory).toEqual([]);
		expect(breakoutB.fileHistory).toEqual([]);
		expect(breakoutA.chatHistory).toHaveLength(1);
		expect(room.notifyPeers).toHaveBeenCalledWith('moderator:clearFiles', {});
	});

	test('without the permission nothing is cleared', async () => {
		const { room, breakoutA } = buildRoom();
		const peer = makePeer();

		await expect(send(room, peer, 'moderator:clearChat')).rejects.toThrow('peer not authorized');
		await expect(send(room, peer, 'moderator:clearFiles')).rejects.toThrow('peer not authorized');
		expect(room.chatHistory).toHaveLength(1);
		expect(breakoutA.chatHistory).toHaveLength(1);
		expect(breakoutA.fileHistory).toHaveLength(1);
	});
});
