import 'jest';

jest.mock('../../src/common/suspiciousClients', () => ({ limitHit: jest.fn(), addressOf: jest.fn(() => '203.0.113.7') }));

import { limitHit } from '../../src/common/suspiciousClients';
import { MAX_PRESENCE_CHANGES_PER_MINUTE, RateLimiter } from '../../src/common/rateLimiter';
import { createPeerMiddleware } from '../../src/middlewares/peerMiddleware';
import { PeerContext } from '../../src/Peer';
import Room from '../../src/Room';

test('a participant clicking past the limit is refused, but not written to the suspicious-clients report', async () => {
	const room = { sessionId: 's', notifyPeers: jest.fn() } as unknown as Room;
	const peer = { id: 'a', raisedHand: false, presenceChanges: new RateLimiter(MAX_PRESENCE_CHANGES_PER_MINUTE, 60_000) };
	const sut = createPeerMiddleware({ room });
	const toggle = (raisedHand: boolean) =>
		sut({ peer, message: { method: 'raisedHand', data: { raisedHand } }, response: {}, handled: false } as unknown as PeerContext, jest.fn());

	for (let i = 0; i < MAX_PRESENCE_CHANGES_PER_MINUTE; i++) await toggle(i % 2 === 0);
	for (let i = 0; i < 20; i++) await expect(toggle(true)).rejects.toThrow('too many changes');

	expect(limitHit).not.toHaveBeenCalled();
});
