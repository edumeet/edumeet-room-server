import 'jest';
import Room from '../../src/Room';
import { Peer, PeerContext } from '../../src/Peer';
import MediaService from '../../src/MediaService';
import BreakoutRoom from '../../src/BreakoutRoom';

const created: Peer[] = [];

const makePeer = (headless = false): Peer => {
	const peer = new Peer({ id: `p-${created.length}`, sessionId: 's', reconnectKey: 'k', headless });

	jest.spyOn(peer, 'notify').mockImplementation(() => undefined);
	created.push(peer);

	return peer;
};

const makeRoom = (): Room => new Room({ id: 'r', tenantId: 1, mediaService: {} as unknown as MediaService });

const request = async (peer: Peer, method: string, data: Record<string, unknown> = {}): Promise<PeerContext> => {
	const context = { peer, message: { method, data }, response: {}, handled: false } as unknown as PeerContext;

	await peer.pipeline.execute(context);

	return context;
};

afterEach(() => {
	for (const peer of created.splice(0)) if (!peer.closed) peer.close();
});

describe('a headless peer in the room', () => {
	test('is announced with the headless flag and listed with the others', () => {
		const room = makeRoom();
		const human = makePeer();
		const bot = makePeer(true);

		room.joinPeer(human);
		room.joinPeer(bot);

		expect(human.notify).toHaveBeenCalledWith({ method: 'newPeer', data: expect.objectContaining({ id: bot.id, headless: true }) });
		expect(room.getPeers().map((p) => p.id)).toEqual([ human.id, bot.id ]);
		expect(room.participants.map((p) => p.id)).toEqual([ human.id ]);
		expect(human.peerInfo.headless).toBe(false);
	});

	test('cannot chat, raise a hand, vote to end the meeting or moderate', async () => {
		const room = makeRoom();
		const bot = makePeer(true);

		room.joinPeer(bot);

		for (const method of [ 'chatMessage', 'raisedHand', 'escapeMeeting', 'moderator:muteAll', 'lockRoom', 'sendFile', 'updateCanvasState', 'changeDisplayName' ]) {
			const context = await request(bot, method, { raisedHand: true, escapeMeeting: true });

			expect(context.handled).toBe(false);
		}
	});

	test('still reaches the media and MLS handlers', async () => {
		const room = makeRoom();
		const bot = makePeer(true);

		room.joinPeer(bot);

		await expect(request(bot, 'resumeConsumer', { consumerId: 'missing' })).rejects.toThrow();
		await expect(request(bot, 'mlsKeyPackage', {})).rejects.toThrow();
	});

	test('does not keep the room open once the last participant has left', () => {
		const room = makeRoom();
		const closed = jest.fn();
		const human = makePeer();
		const bot = makePeer(true);

		room.once('close', closed);
		room.joinPeer(bot);
		room.joinPeer(human);

		expect(room.empty).toBe(false);

		room.removePeer(human);

		expect(closed).toHaveBeenCalledTimes(1);
		expect(room.closed).toBe(true);
	});

	test('keeps the room open while a participant is still there', () => {
		const room = makeRoom();
		const human = makePeer();
		const bot = makePeer(true);

		room.joinPeer(human);
		room.joinPeer(bot);
		room.removePeer(bot);

		expect(room.closed).toBe(false);
		expect(human.notify).toHaveBeenCalledWith({ method: 'peerClosed', data: { peerId: bot.id } });
	});
});

describe('a headless peer coming back from a long disconnect', () => {
	// eslint-disable-next-line no-unused-vars
	type Admission = { allowPeer: (p: Peer) => void, parkPeer: (p: Peer) => void };

	const lockedRoom = () => {
		const room = makeRoom();
		const admission = room as unknown as Admission;

		room.locked = true;
		const allowPeer = jest.spyOn(admission, 'allowPeer').mockImplementation(() => undefined);
		const parkPeer = jest.spyOn(admission, 'parkPeer').mockImplementation(() => undefined);

		room.resolveRoomReady();

		return { room, allowPeer, parkPeer };
	};

	test('is parked by a locked room when it arrives for the first time', async () => {
		const { room, allowPeer, parkPeer } = lockedRoom();

		await room.addPeer(makePeer(true));

		expect(parkPeer).toHaveBeenCalledTimes(1);
		expect(allowPeer).not.toHaveBeenCalled();
	});

	test('is admitted again by a locked room on a reconnect when the tenant verified it', async () => {
		const { room, allowPeer, parkPeer } = lockedRoom();
		const bot = new Peer({ id: 'vbot', sessionId: 's', reconnectKey: 'k', headless: true, botVerified: true });

		jest.spyOn(bot, 'notify').mockImplementation(() => undefined);
		created.push(bot);

		await room.addPeer(bot, true);

		expect(allowPeer).toHaveBeenCalledTimes(1);
		expect(parkPeer).not.toHaveBeenCalled();
	});

	test('waits in the lobby of a locked room on a reconnect when nobody verified it, like a guest', async () => {
		const { room, allowPeer, parkPeer } = lockedRoom();

		await room.addPeer(makePeer(true), true);

		expect(parkPeer).toHaveBeenCalledTimes(1);
		expect(allowPeer).not.toHaveBeenCalled();
	});

	test('does not let a participant through the lock on a reconnect', async () => {
		const { room, allowPeer, parkPeer } = lockedRoom();

		await room.addPeer(makePeer(), true);

		expect(parkPeer).toHaveBeenCalledTimes(1);
		expect(allowPeer).not.toHaveBeenCalled();
	});
});

describe('a headless peer let in but not joined when the room is locked', () => {
	const openRoom = () => {
		const room = makeRoom();

		room.locked = false;
		jest.spyOn(room as unknown as { assignRouter: () => Promise<void> }, 'assignRouter').mockResolvedValue(undefined);
		room.resolveRoomReady();

		return room;
	};

	test('goes back to the lobby and cannot join, unless the tenant verified it', async () => {
		const room = openRoom();
		const unverified = makePeer(true);
		const verified = new Peer({ id: 'vbot', sessionId: 's', reconnectKey: 'k', headless: true, botVerified: true });

		jest.spyOn(verified, 'notify').mockImplementation(() => undefined);
		created.push(verified);

		await room.addPeer(unverified);
		await room.addPeer(verified);
		expect(room.pendingPeers.items).toEqual([ unverified, verified ]);

		room.locked = true;

		expect(room.lobbyPeers.items).toEqual([ unverified ]);
		expect(room.pendingPeers.items).toEqual([ verified ]);
		expect(unverified.admitted).toBe(false);
		expect((await request(unverified, 'join', { sessionId: room.sessionId })).handled).toBe(false);
		expect(room.peers.items).not.toContain(unverified);
		expect((await request(verified, 'join', { sessionId: room.sessionId })).handled).toBe(true);
		expect(room.peers.items).toContain(verified);
	});
});

describe('a headless peer and the meeting token', () => {
	// eslint-disable-next-line no-unused-vars
	type Admission = { allowPeer: (p: Peer) => void, parkPeer: (p: Peer) => void };

	const meetingsOnlyRoom = () => {
		const room = makeRoom();
		const admission = room as unknown as Admission;

		room.managedId = '7';
		room.meetingsOnly = true;
		room.validateMeetingToken = jest.fn(async () => ({ found: false }));
		const allowPeer = jest.spyOn(admission, 'allowPeer').mockImplementation(() => undefined);

		jest.spyOn(admission, 'parkPeer').mockImplementation(() => undefined);
		room.resolveRoomReady();

		return { room, allowPeer };
	};

	test('a verified bot needs no meeting token', async () => {
		const { room, allowPeer } = meetingsOnlyRoom();
		const bot = new Peer({ id: 'vbot', sessionId: 's', reconnectKey: 'k', headless: true, botVerified: true });

		jest.spyOn(bot, 'notify').mockImplementation(() => undefined);
		created.push(bot);

		await room.addPeer(bot);

		expect(room.validateMeetingToken).not.toHaveBeenCalled();
		expect(allowPeer).toHaveBeenCalledTimes(1);
	});

	test('a generic bot is asked for one like anybody else', async () => {
		const { room, allowPeer } = meetingsOnlyRoom();
		const bot = makePeer(true);

		await room.addPeer(bot);

		expect(bot.notify).toHaveBeenCalledWith({ method: 'meetingTokenRejected', data: { reason: 'required' } });
		expect(allowPeer).not.toHaveBeenCalled();
	});
});

describe('a headless peer sent to a breakout room', () => {
	const roomWithBreakout = (defaultPermissions: string[] = [ 'CHANGE_ROOM' ]) => {
		const room = makeRoom();
		const breakout = new BreakoutRoom({ parent: room, name: 'b' });

		room.defaultRole = { name: 'Default', permissions: defaultPermissions.map((name) => ({ name })) } as unknown as Room['defaultRole'];
		room.breakoutRooms.set(breakout.sessionId, breakout);

		return { room, breakout };
	};

	const botFor = (id: string, sessionId: string, botVerified = false): Peer => {
		const bot = new Peer({ id, sessionId: 's', reconnectKey: 'k', headless: true, botVerified, botSessionId: sessionId });

		jest.spyOn(bot, 'notify').mockImplementation(() => undefined);
		created.push(bot);

		return bot;
	};

	test('is placed there before it is announced, and listed with that session', () => {
		const { room, breakout } = roomWithBreakout();
		const human = makePeer();
		const bot = new Peer({ id: 'bbot', sessionId: room.sessionId, reconnectKey: 'k', headless: true, botSessionId: breakout.sessionId });

		jest.spyOn(bot, 'notify').mockImplementation(() => undefined);
		created.push(bot);
		room.joinPeer(human);
		room.joinPeer(bot);

		expect(bot.sessionId).toBe(breakout.sessionId);
		expect(breakout.peers.items).toContain(bot);
		expect(human.notify).toHaveBeenCalledWith({ method: 'newPeer', data: expect.objectContaining({ id: bot.id, headless: true, sessionId: breakout.sessionId }) });
	});

	test('is refused and closed when the breakout room is gone by the time it joins', () => {
		const { room, breakout } = roomWithBreakout();
		const bot = new Peer({ id: 'bbot2', sessionId: room.sessionId, reconnectKey: 'k', headless: true, botSessionId: breakout.sessionId });

		jest.spyOn(bot, 'notify').mockImplementation(() => undefined);
		created.push(bot);
		room.breakoutRooms.delete(breakout.sessionId);
		room.joinPeer(bot);

		expect(bot.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'sessionNotOpen' } });
		expect(bot.closed).toBe(true);
		expect(room.peers.items).not.toContain(bot);
	});

	test('without the tenant\'s key, is refused where participants may not change rooms on their own', () => {
		for (const defaultPermissions of [ [ 'SEND_CHAT' ], [] ]) {
			const { room, breakout } = roomWithBreakout(defaultPermissions);
			const bot = botFor(`bbot-${defaultPermissions.length}`, breakout.sessionId);

			room.joinPeer(bot);

			expect(bot.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'botsNotAllowed' } });
			expect(bot.closed).toBe(true);
			expect(breakout.peers.items).not.toContain(bot);
			expect(room.peers.items).not.toContain(bot);
		}
	});

	test('without the tenant\'s key, is refused once breakout rooms are switched off, also for one still open', () => {
		const { room, breakout } = roomWithBreakout();

		room.breakoutsEnabled = false;
		const bot = botFor('bbot-off', breakout.sessionId);
		const recorder = botFor('vbot-off', breakout.sessionId, true);

		room.joinPeer(bot);
		room.joinPeer(recorder);

		expect(bot.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'botsNotAllowed' } });
		expect(bot.closed).toBe(true);
		expect(breakout.peers.items).toContain(recorder);
	});

	test('without the tenant\'s key, is refused in a room without a default role', () => {
		const { room, breakout } = roomWithBreakout();

		room.defaultRole = undefined;
		const bot = botFor('bbot-norole', breakout.sessionId);

		room.joinPeer(bot);

		expect(bot.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'botsNotAllowed' } });
		expect(bot.closed).toBe(true);
	});

	test('without the tenant\'s key, is told it is not allowed before it learns whether the session exists', () => {
		const { room } = roomWithBreakout([ 'SEND_CHAT' ]);
		const bot = botFor('bbot-guess', 'no-such-session');

		room.joinPeer(bot);

		expect(bot.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'botsNotAllowed' } });
	});

	test('with the tenant\'s key (a recorder, streamer or transcriber), is placed there whatever the default role', () => {
		for (const defaultPermissions of [ [ 'SEND_CHAT' ], [] ]) {
			const { room, breakout } = roomWithBreakout(defaultPermissions);
			const bot = botFor(`vbot-${defaultPermissions.length}`, breakout.sessionId, true);

			room.joinPeer(bot);

			expect(bot.closed).toBe(false);
			expect(bot.sessionId).toBe(breakout.sessionId);
			expect(breakout.peers.items).toContain(bot);
		}
	});

	test('a participant ignores any session named at connection', () => {
		const { room, breakout } = roomWithBreakout();
		const human = new Peer({ id: 'h2', sessionId: room.sessionId, reconnectKey: 'k', botSessionId: breakout.sessionId });

		jest.spyOn(human, 'notify').mockImplementation(() => undefined);
		created.push(human);
		room.joinPeer(human);

		expect(human.botSessionId).toBeUndefined();
		expect(human.sessionId).toBe(room.sessionId);
	});
});

describe('a peer let into the room', () => {
	const openRoom = (locked = false): Room => {
		const room = makeRoom();

		room.locked = locked;
		jest.spyOn(room as unknown as { assignRouter: () => void }, 'assignRouter').mockImplementation(() => undefined);
		room.resolveRoomReady();

		return room;
	};

	test('is marked as let in, by the door or from the lobby, and one left waiting is not', async () => {
		const open = openRoom();
		const bot = makePeer(true);

		await open.addPeer(bot);
		expect(bot.admitted).toBe(true);

		const locked = openRoom(true);
		const waiting = makePeer(true);

		await locked.addPeer(waiting);
		expect(waiting.admitted).toBe(false);

		locked.promotePeer(waiting);
		expect(waiting.admitted).toBe(true);
	});
});
