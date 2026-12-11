import { createPeerMiddleware } from '../../../src/middlewares/peerMiddleware';
import { MAX_PRESENCE_CHANGES_PER_MINUTE, MAX_RECORDING_CHANGES_PER_MINUTE, RateLimiter } from '../../../src/common/rateLimiter';
import { PeerContext } from '../../../src/Peer';
import Room from '../../../src/Room';

const next = jest.fn();

afterEach(() => {
	jest.clearAllMocks();
});

const createRoom = () => ({
	id: 'id',
	sessionId: 'id1',
	notifyPeers: jest.fn()
} as unknown as Room);

test('Should throw on a display name that is not a string', async () => {
	const room = createRoom();
	const sut = createPeerMiddleware({ room });

	const peer = { id: 'peer1', displayName: 'Peer One', presenceChanges: new RateLimiter(MAX_PRESENCE_CHANGES_PER_MINUTE, 60_000) };
	const message = { method: 'changeDisplayName', data: { displayName: { evil: true } } };

	const context = { peer, message, handled: false } as unknown as PeerContext;

	await expect(sut(context, next)).rejects.toThrow();
	expect(peer.displayName).toBe('Peer One');
	expect(room.notifyPeers).not.toHaveBeenCalled();
});

test('Should throw on an empty display name', async () => {
	const room = createRoom();
	const sut = createPeerMiddleware({ room });

	const peer = { id: 'peer1', displayName: 'Peer One', presenceChanges: new RateLimiter(MAX_PRESENCE_CHANGES_PER_MINUTE, 60_000) };
	const message = { method: 'changeDisplayName', data: { displayName: '   ' } };

	const context = { peer, message, handled: false } as unknown as PeerContext;

	await expect(sut(context, next)).rejects.toThrow();
	expect(peer.displayName).toBe('Peer One');
});

test('Should throw on an over long display name', async () => {
	const room = createRoom();
	const sut = createPeerMiddleware({ room });

	const peer = { id: 'peer1', displayName: 'Peer One', presenceChanges: new RateLimiter(MAX_PRESENCE_CHANGES_PER_MINUTE, 60_000) };
	const message = { method: 'changeDisplayName', data: { displayName: 'a'.repeat(129) } };

	const context = { peer, message, handled: false } as unknown as PeerContext;

	await expect(sut(context, next)).rejects.toThrow();
	expect(peer.displayName).toBe('Peer One');
});

test('Should notify peers on a valid display name', async () => {
	const room = createRoom();
	const sut = createPeerMiddleware({ room });

	const peer = { id: 'peer1', displayName: 'Peer One', presenceChanges: new RateLimiter(MAX_PRESENCE_CHANGES_PER_MINUTE, 60_000) };
	const message = { method: 'changeDisplayName', data: { displayName: 'Peer Two' } };

	const context = { peer, message, handled: false } as unknown as PeerContext;

	await sut(context, next);

	expect(peer.displayName).toBe('Peer Two');
	expect(room.notifyPeers).toHaveBeenCalled();
	expect(context.handled).toBeTruthy();
});

// A display name goes into every chat message and file entry of the history.
test('A display name is cleaned of control characters and broken surrogate pairs before it is stored and sent', async () => {
	const room = createRoom();
	const sut = createPeerMiddleware({ room });
	const peer = { id: 'peer1', displayName: 'Peer One', presenceChanges: new RateLimiter(MAX_PRESENCE_CHANGES_PER_MINUTE, 60_000) };
	const change = (displayName: string) =>
		sut({ peer, message: { method: 'changeDisplayName', data: { displayName } }, handled: false } as unknown as PeerContext, next);

	await change('Anna\nNowak\u0000\u001b[1m \ud800 \u0085zażółć 🙂');

	expect(peer.displayName).toBe('Anna Nowak  [1m �  zażółć 🙂');
	expect(room.notifyPeers).toHaveBeenCalledWith('changeDisplayName', { peerId: 'peer1', displayName: peer.displayName }, peer);

	await expect(change('\u0000\n\t')).rejects.toThrow('invalid display name');
	expect(peer.displayName).toBe('Anna Nowak  [1m �  zażółć 🙂');
});

describe('escapeMeeting', () => {
	const voteRoom = (participants: { escapeMeeting: boolean }[]) => ({
		id: 'id',
		sessionId: 'id1',
		notifyPeers: jest.fn(),
		close: jest.fn(),
		participants,
	} as unknown as Room);

	const vote = async (room: Room) => {
		const sut = createPeerMiddleware({ room });
		const peer = { id: 'peer1', escapeMeeting: false };
		const context = { peer, message: { method: 'escapeMeeting', data: { escapeMeeting: true } }, handled: false } as unknown as PeerContext;

		await sut(context, next);

		return context;
	};

	test('closes the room once every participant has voted', async () => {
		const room = voteRoom([ { escapeMeeting: true }, { escapeMeeting: true } ]);
		const context = await vote(room);

		expect(context.peer.escapeMeeting).toBe(true);
		expect(room.notifyPeers).toHaveBeenCalledWith('escapeMeeting', {});
		expect(room.close).toHaveBeenCalledTimes(1);
	});

	test('waits while a participant has not voted', async () => {
		const room = voteRoom([ { escapeMeeting: true }, { escapeMeeting: false } ]);

		await vote(room);

		expect(room.close).not.toHaveBeenCalled();
	});
});

describe('self-reported peer state', () => {
	const stateRoom = (reactionsEnabled = true) => ({
		id: 'id',
		sessionId: 'id1',
		notifyPeers: jest.fn(),
		close: jest.fn(),
		participants: [],
		reactionsEnabled,
	} as unknown as Room);

	const send = (room: Room, method: string, data: Record<string, unknown>) => {
		const sut = createPeerMiddleware({ room });
		const peer = { id: 'peer1', sendReaction: null, raisedHand: false, recording: false, escapeMeeting: false, presenceChanges: new RateLimiter(MAX_PRESENCE_CHANGES_PER_MINUTE, 60_000), recordingChanges: new RateLimiter(MAX_RECORDING_CHANGES_PER_MINUTE, 60_000) };
		const context = { peer, message: { method, data }, handled: false } as unknown as PeerContext;

		return { context, peer, result: sut(context, next) };
	};

	test.each([ 'thumbup', 'clap', 'party', 'laugh', null ])('relays the reaction %p', async (reaction) => {
		const room = stateRoom();
		const { peer, result } = send(room, 'reaction', { reaction });

		await result;

		expect(peer.sendReaction).toBe(reaction);
		expect(room.notifyPeers).toHaveBeenCalledWith('reaction', expect.objectContaining({ reaction }), peer);
	});

	test.each([ '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'smile', '', 42, {}, [ 'clap' ], undefined ])(
		'refuses the reaction %p',
		async (reaction) => {
			const room = stateRoom();
			const { peer, result } = send(room, 'reaction', { reaction });

			await expect(result).rejects.toThrow();
			expect(peer.sendReaction).toBeNull();
			expect(room.notifyPeers).not.toHaveBeenCalled();
		}
	);

	test('refuses reactions while the room has them disabled', async () => {
		const room = stateRoom(false);
		const { peer, result } = send(room, 'reaction', { reaction: 'clap' });

		await expect(result).rejects.toThrow();
		expect(peer.sendReaction).toBeNull();
		expect(room.notifyPeers).not.toHaveBeenCalled();
	});

	test.each([ 'raisedHand', 'recording', 'escapeMeeting' ])('%s accepts a boolean', async (method) => {
		const room = stateRoom();
		const { peer, result } = send(room, method, { [method]: true });

		await result;

		expect((peer as Record<string, unknown>)[method]).toBe(true);
	});

	test.each([ 'raisedHand', 'recording', 'escapeMeeting' ])('%s refuses a value that is not a boolean', async (method) => {
		for (const value of [ 'yes', 1, {}, null, undefined ]) {
			const room = stateRoom();
			const { peer, result } = send(room, method, { [method]: value });

			await expect(result).rejects.toThrow();
			expect((peer as Record<string, unknown>)[method]).toBe(false);
			expect(room.notifyPeers).not.toHaveBeenCalled();
			expect(room.close).not.toHaveBeenCalled();
		}
	});
});
