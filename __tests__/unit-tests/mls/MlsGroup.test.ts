import { DEPARTURE_COMMIT_MS, FOUNDER_TIMEOUT_MS, JOINER_TIMEOUT_MS, MlsGroup } from '../../../src/mls/MlsGroup';

test('The first peer to ask founds the group and later peers wait until it has published', () => {
	const group = new MlsGroup();

	expect(group.join('alice', 1000)).toEqual({ role: 'founder' });
	expect(group.join('bob', 1001)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number) });
	expect(group.founder).toBe('alice');

	expect(group.publish('bob', 0, 'gi-bob')).toBe(false);
	expect(group.publish('alice', 3, 'gi-alice')).toBe(false);
	expect(group.exists).toBe(false);

	expect(group.publish('alice', 0, 'gi-alice')).toBe(true);
	expect(group.exists).toBe(true);
	expect(group.epoch).toBe(0);
	expect(group.founder).toBeUndefined();

	expect(group.join('bob', 1002)).toEqual({ role: 'joiner', epoch: 0, groupInfo: 'gi-alice' });
});

test('A founder that asks again keeps its role but gets no more time, and a founder that never publishes times out', () => {
	const group = new MlsGroup();

	expect(group.join('alice', 1000)).toEqual({ role: 'founder' });
	expect(group.join('alice', 1500)).toEqual({ role: 'founder' });
	expect(group.join('alice', 1000 + FOUNDER_TIMEOUT_MS - 2)).toEqual({ role: 'founder' });
	expect(group.join('bob', 1000 + FOUNDER_TIMEOUT_MS - 1)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number) });
	expect(group.join('bob', 1000 + FOUNDER_TIMEOUT_MS)).toEqual({ role: 'founder' });
	expect(group.founder).toBe('bob');

	expect(group.publish('alice', 0, 'gi-alice')).toBe(false);
	expect(group.publish('bob', 0, 'gi-bob')).toBe(true);
});

test('A founder that leaves before publishing frees the role at once', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.removePeer('alice');

	expect(group.join('bob', 1001)).toEqual({ role: 'founder' });
});

test('Commits are accepted only when built on the current epoch, and the first of two concurrent ones wins', () => {
	const group = new MlsGroup();

	expect(group.commit('alice', 0, 'gi')).toEqual({ accepted: false, epoch: -1 });

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');
	group.removePeer('gone');

	expect(group.commit('alice', 0, 'gi1')).toEqual({ accepted: true, epoch: 1 });
	expect(group.commit('bob', 0, 'gi1-bob')).toEqual({ accepted: false, epoch: 1 });
	expect(group.epoch).toBe(1);
	expect(group.join('carol', 2000)).toEqual({ role: 'joiner', epoch: 1, groupInfo: 'gi1' });

	expect(group.commit('bob', 2, 'gi-future')).toEqual({ accepted: false, epoch: 1 });
	group.removePeer('gone-too');
	expect(group.commit('bob', 1, 'gi2')).toEqual({ accepted: true, epoch: 2 });
	expect(group.join('dave', 3000)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number) });
	expect(group.join('carol', 3001)).toEqual({ role: 'joiner', epoch: 2, groupInfo: 'gi2' });
	expect(group.commit('carol', 2, 'gi3')).toEqual({ accepted: true, epoch: 3 });
	expect(group.join('dave', 3002)).toEqual({ role: 'joiner', epoch: 3, groupInfo: 'gi3' });
});

test('A GroupInfo can be restated for the current epoch, and only by the member that produced it', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');
	expect(group.publish('alice', 0, 'gi0-again')).toBe(true);
	expect(group.publish('bob', 0, 'not-mine')).toBe(false);

	group.removePeer('gone');
	group.commit('bob', 0, 'gi1');

	expect(group.publish('bob', 0, 'stale')).toBe(false);
	expect(group.publish('alice', 1, 'not-mine-either')).toBe(false);
	expect(group.publish('bob', 1, 'fresh')).toBe(true);
	expect(group.join('carol', 2000)).toEqual({ role: 'joiner', epoch: 1, groupInfo: 'fresh' });
});

test('Key packages are kept per peer until the peer leaves, and reset clears everything', () => {
	const group = new MlsGroup();

	group.storeKeyPackage('alice', 'kp-a');
	group.storeKeyPackage('bob', 'kp-b');
	group.storeKeyPackage('bob', 'kp-b2');

	expect(group.keyPackages()).toEqual({ alice: 'kp-a', bob: 'kp-b2' });

	group.removePeer('bob');

	expect(group.keyPackages()).toEqual({ alice: 'kp-a' });

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');
	group.reset();

	expect(group.exists).toBe(false);
	expect(group.epoch).toBeUndefined();
	expect(group.keyPackages()).toEqual({});
	expect(group.join('carol', 2000)).toEqual({ role: 'founder' });
});

test('Joiners are admitted one at a time: the next gets its turn when the current one commits, leaves or times out', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');

	expect(group.join('bob', 2000)).toEqual({ role: 'joiner', epoch: 0, groupInfo: 'gi0' });
	expect(group.join('carol', 2001)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number) });
	expect(group.join('bob', 2002)).toEqual({ role: 'joiner', epoch: 0, groupInfo: 'gi0' });

	group.removePeer('gone');
	expect(group.commit('alice', 0, 'gi1')).toEqual({ accepted: true, epoch: 1 });
	expect(group.join('carol', 2003)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number) });
	expect(group.join('bob', 2004)).toEqual({ role: 'joiner', epoch: 1, groupInfo: 'gi1' });

	expect(group.commit('bob', 1, 'gi2')).toEqual({ accepted: true, epoch: 2 });
	expect(group.join('carol', 2005)).toEqual({ role: 'joiner', epoch: 2, groupInfo: 'gi2' });
	expect(group.join('dave', 2006)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number) });

	group.removePeer('carol');
	expect(group.join('dave', 2007)).toEqual({ role: 'joiner', epoch: 2, groupInfo: 'gi2' });

	expect(group.join('dave', 2007 + JOINER_TIMEOUT_MS - 2)).toEqual({ role: 'joiner', epoch: 2, groupInfo: 'gi2' });
	expect(group.join('erin', 2007 + JOINER_TIMEOUT_MS - 1)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number) });
	expect(group.join('erin', 2007 + JOINER_TIMEOUT_MS)).toEqual({ role: 'joiner', epoch: 2, groupInfo: 'gi2' });
	expect(group.join('dave', 2008 + JOINER_TIMEOUT_MS)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number) });
});

// The client commits to add itself in its turn, or to remove members who left. Any other commit
// would only be passed on to everyone, as often as a member sends it.
test('A commit needs a reason: the joiner whose turn it is, or a member who left', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');

	expect(group.commit('alice', 0, 'gi1')).toEqual({ accepted: false, epoch: 0 });

	expect(group.join('bob', 2000)).toEqual({ role: 'joiner', epoch: 0, groupInfo: 'gi0' });
	expect(group.commit('carol', 0, 'gi1')).toEqual({ accepted: false, epoch: 0 });
	expect(group.commit('bob', 0, 'gi1')).toEqual({ accepted: true, epoch: 1 });
	expect(group.commit('bob', 1, 'gi2')).toEqual({ accepted: false, epoch: 1 });

	group.removePeer('dave');
	expect(group.commit('carol', 1, 'gi2')).toEqual({ accepted: true, epoch: 2 });
	expect(group.commit('carol', 2, 'gi3')).toEqual({ accepted: false, epoch: 2 });
});

test('A joiner that commits does not use up a departure that is still to be removed', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');
	group.removePeer('gone');
	group.join('erin', 2000);

	expect(group.commit('erin', 0, 'gi1')).toEqual({ accepted: true, epoch: 1 });
	expect(group.commit('alice', 1, 'gi2')).toEqual({ accepted: true, epoch: 2 });
	expect(group.commit('alice', 2, 'gi3')).toEqual({ accepted: false, epoch: 2 });
});

// The lowest member removes X; Y leaves while that commit is on its way, and needs one of its own.
test('Each member that leaves lets one commit through, for DEPARTURE_COMMIT_MS', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');
	group.removePeer('x', 2000);
	group.removePeer('y', 2100);

	expect(group.commit('alice', 0, 'gi1', 2200)).toEqual({ accepted: true, epoch: 1 });
	expect(group.commit('alice', 1, 'gi2', 2300)).toEqual({ accepted: true, epoch: 2 });
	expect(group.commit('alice', 2, 'gi3', 2400)).toEqual({ accepted: false, epoch: 2 });

	group.removePeer('z', 3000);

	expect(group.commit('bob', 2, 'gi3', 3000 + DEPARTURE_COMMIT_MS)).toEqual({ accepted: false, epoch: 2 });
});

test('A GroupInfo or commit of another group never replaces the group\'s state', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	expect(group.publish('alice', 0, 'gi0', 'group-a')).toBe(true);
	expect(group.publish('alice', 0, 'gi0-b', 'group-b')).toBe(false);
	expect(group.publish('alice', 0, 'gi0-again', 'group-a')).toBe(true);

	group.join('bob', 2000);
	expect(group.commit('bob', 0, 'gi1-b', 2001, 'group-b')).toEqual({ accepted: false, epoch: 0 });
	expect(group.commit('bob', 0, 'gi1', 2002, 'group-a')).toEqual({ accepted: true, epoch: 1 });
	expect(group.join('carol', 3000)).toEqual({ role: 'joiner', epoch: 1, groupInfo: 'gi1' });

	group.reset();
	group.join('dave', 4000);
	expect(group.publish('dave', 0, 'gi0-b', 'group-b')).toBe(true);
});

test('A founder whose time ran out does not found again until a group exists, so two peers cannot pass the role around', () => {
	const group = new MlsGroup();

	expect(group.join('alice', 1000)).toEqual({ role: 'founder' });
	expect(group.join('bob', 1000 + FOUNDER_TIMEOUT_MS)).toEqual({ role: 'founder' });
	expect(group.join('alice', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 1)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number) });
	expect(group.join('carol', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 2)).toEqual({ role: 'founder' });
	expect(group.join('bob', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 3)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number) });
	expect(group.publish('carol', 0, 'gi0')).toBe(true);
	expect(group.join('alice', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 4)).toEqual({ role: 'joiner', epoch: 0, groupInfo: 'gi0' });
});

test('The cheap checks of a commit can be asked first, without the messages', () => {
	const group = new MlsGroup();

	expect(group.commitRefusal('alice', 0, 1000)).toEqual({ accepted: false, epoch: -1 });

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');

	expect(group.commitRefusal('bob', 0, 1001)).toEqual({ accepted: false, epoch: 0 });
	group.join('bob', 1002);
	expect(group.commitRefusal('bob', 1, 1003)).toEqual({ accepted: false, epoch: 0 });
	expect(group.commitRefusal('bob', 0, 1004)).toBeUndefined();
});

test('A commit that more than half of the other members cannot apply is undone, once', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');
	group.join('bob', 1001);
	expect(group.commit('bob', 0, 'gi1', 1002)).toEqual({ accepted: true, epoch: 1 });
	group.join('carol', 1003);
	expect(group.commit('carol', 1, 'gi2', 1004)).toEqual({ accepted: true, epoch: 2 });
	group.join('mallory', 1005);
	expect(group.commit('mallory', 2, 'junk', 1006)).toEqual({ accepted: true, epoch: 3 });

	expect(group.reject('mallory', 3)).toEqual({ rolledBack: false, epoch: 3 });
	expect(group.reject('dave', 3)).toEqual({ rolledBack: false, epoch: 3 });
	expect(group.reject('alice', 2)).toEqual({ rolledBack: false, epoch: 3 });
	expect(group.reject('alice', 3)).toEqual({ rolledBack: false, epoch: 3 });
	expect(group.reject('alice', 3)).toEqual({ rolledBack: false, epoch: 3 });
	expect(group.reject('bob', 3)).toEqual({ rolledBack: true, epoch: 2 });

	expect(group.epoch).toBe(2);
	expect(group.join('dave', 1007)).toEqual({ role: 'joiner', epoch: 2, groupInfo: 'gi2' });
	expect(group.reject('carol', 2)).toEqual({ rolledBack: false, epoch: 2 });
});

test('One member alone cannot undo a commit the others applied', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');
	group.join('bob', 1001);
	group.commit('bob', 0, 'gi1', 1002);
	group.join('carol', 1003);
	expect(group.commit('carol', 1, 'gi2', 1004)).toEqual({ accepted: true, epoch: 2 });

	expect(group.reject('alice', 2)).toEqual({ rolledBack: false, epoch: 2 });
	group.removePeer('bob', 1005);
	expect(group.reject('alice', 2)).toEqual({ rolledBack: true, epoch: 1 });
});

test('Undoing a commit that used a departure gives the departure back for the real removal', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');
	group.join('bob', 1001);
	group.commit('bob', 0, 'gi1', 1002);
	group.join('carol', 1003);
	group.commit('carol', 1, 'gi2', 1004);
	group.removePeer('erin', 2000);

	expect(group.commit('bob', 2, 'junk', 2001)).toEqual({ accepted: true, epoch: 3 });
	expect(group.reject('alice', 3)).toEqual({ rolledBack: false, epoch: 3 });
	expect(group.reject('carol', 3)).toEqual({ rolledBack: true, epoch: 2 });
	expect(group.commit('carol', 2, 'gi3', 2002)).toEqual({ accepted: true, epoch: 3 });
});
