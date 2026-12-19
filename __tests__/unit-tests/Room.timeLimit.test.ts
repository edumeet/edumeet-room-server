import 'jest';

jest.mock('../../src/common/token', () => ({
	verifyPeer: (token?: string) => token || undefined
}));

import Room from '../../src/Room';
import { Peer, PeerContext } from '../../src/Peer';
import MediaService from '../../src/MediaService';

const created: Peer[] = [];

const makePeer = ({ managedId, headless }: { managedId?: string, headless?: boolean } = {}): Peer => {
	const peer = new Peer({ id: `p-${created.length}`, sessionId: 's', reconnectKey: 'k', managedId, headless });

	jest.spyOn(peer, 'notify').mockImplementation(() => undefined);
	created.push(peer);

	return peer;
};

const makeRoom = (): Room => new Room({ id: 'r', tenantId: 1, mediaService: {} as unknown as MediaService });

const told = (peer: Peer, method: string): boolean =>
	(peer.notify as jest.Mock).mock.calls.some(([ n ]) => n.method === method);

const toldTimeLimit = (peer: Peer): boolean => told(peer, 'timeLimitReached');

beforeEach(() => {
	jest.useFakeTimers();
});

afterEach(() => {
	for (const peer of created.splice(0)) if (!peer.closed) peer.close();
	jest.useRealTimers();
});

describe('Room.startTimeLimit()', () => {
	test.each([ undefined, null, 0, -5, Number.NaN, 'abc' ])('%p sets no limit', (minutes) => {
		const room = makeRoom();

		room.startTimeLimit(minutes);
		jest.advanceTimersByTime(365 * 24 * 60 * 60_000);

		expect(room.timeLimitEndsAt).toBeUndefined();
		expect(room.timeLimitRemaining).toBeUndefined();
		expect(room.closed).toBe(false);
		room.close();
	});

	test('ends the meeting for joined, admitted and waiting peers when the time is up', () => {
		const room = makeRoom();
		const joined = makePeer();
		const pending = makePeer();
		const waiting = makePeer();

		room.peers.add(joined);
		room.pendingPeers.add(pending);
		room.lobbyPeers.add(waiting);
		room.startTimeLimit(2);

		expect(room.timeLimitMinutes).toBe(2);
		expect(room.timeLimitRemaining).toBe(120_000);

		jest.advanceTimersByTime(119_999);
		expect(room.closed).toBe(false);
		expect(room.timeLimitRemaining).toBe(1);

		jest.advanceTimersByTime(1);
		expect(room.closed).toBe(true);
		expect(toldTimeLimit(joined)).toBe(true);
		expect(toldTimeLimit(pending)).toBe(true);
		expect(toldTimeLimit(waiting)).toBe(true);
		expect(joined.closed).toBe(true);
	});

	test('counts from when the room opened, not from when the limit was read', () => {
		const room = makeRoom();

		jest.advanceTimersByTime(20_000);
		room.startTimeLimit(1);

		expect(room.timeLimitRemaining).toBe(40_000);
		jest.advanceTimersByTime(40_000);
		expect(room.closed).toBe(true);
	});

	test('a room that closed before the time is up tells no one', () => {
		const room = makeRoom();
		const joined = makePeer();

		room.peers.add(joined);
		room.startTimeLimit(1);
		room.close();
		expect(jest.getTimerCount()).toBe(0);
		jest.advanceTimersByTime(60_000);

		expect(toldTimeLimit(joined)).toBe(false);
	});

	test('the first limit stays: a second call does not move the end', () => {
		const room = makeRoom();

		room.startTimeLimit(1);
		room.startTimeLimit(30);

		expect(room.timeLimitMinutes).toBe(1);
		jest.advanceTimersByTime(60_000);
		expect(room.closed).toBe(true);
	});

	test('a closed room starts no limit', () => {
		const room = makeRoom();

		room.close();
		room.startTimeLimit(1);

		expect(room.timeLimitEndsAt).toBeUndefined();
	});

	test('a limit over 24 hours counts as 24 hours', () => {
		const room = makeRoom();

		room.startTimeLimit(50_000);

		expect(room.timeLimitMinutes).toBe(1440);
		jest.advanceTimersByTime((1440 * 60_000) - 1);
		expect(room.closed).toBe(false);

		jest.advanceTimersByTime(1);
		expect(room.closed).toBe(true);
	});
});

describe('a signed-in participant', () => {
	test('who joins lifts the limit for the rest of the meeting, and everyone is told', () => {
		const room = makeRoom();
		const guest = makePeer();
		const member = makePeer({ managedId: '42' });

		room.startTimeLimit(1);
		room.joinPeer(guest);
		expect(room.timeLimitEndsAt).toBeDefined();

		room.joinPeer(member);

		expect(room.timeLimitEndsAt).toBeUndefined();
		expect(room.timeLimitMinutes).toBeUndefined();
		expect(told(guest, 'timeLimitLifted')).toBe(true);
		jest.advanceTimersByTime(24 * 60 * 60_000);
		expect(room.closed).toBe(false);
		expect(toldTimeLimit(guest)).toBe(false);
		room.close();
	});

	test('who signs in during the meeting lifts the limit', async () => {
		const room = makeRoom();
		const guest = makePeer();

		room.startTimeLimit(1);
		room.joinPeer(guest);

		await guest.pipeline.execute({ peer: guest, message: { method: 'updateToken', data: { token: '42' } }, response: {}, handled: false } as unknown as PeerContext);

		expect(room.timeLimitEndsAt).toBeUndefined();
		expect(told(guest, 'timeLimitLifted')).toBe(true);
		jest.advanceTimersByTime(60_000);
		expect(room.closed).toBe(false);
		room.close();
	});

	test('that is a bot does not lift the limit', () => {
		const room = makeRoom();
		const guest = makePeer();
		const bot = makePeer({ managedId: '42', headless: true });

		room.startTimeLimit(1);
		room.joinPeer(guest);
		room.joinPeer(bot);

		expect(room.timeLimitEndsAt).toBeDefined();
		expect(told(guest, 'timeLimitLifted')).toBe(false);
		jest.advanceTimersByTime(60_000);
		expect(room.closed).toBe(true);
	});
});
