import { DEPARTURE_COMMIT_MS, FOUNDER_TIMEOUT_MS, JOINER_TIMEOUT_MS, MlsGroup, UNDO_BUDGET_BYTES, UNDO_WINDOW_MS, WAIT_RETRY_MS, WAITER_STALE_MS } from '../../../src/mls/MlsGroup';

test('The first peer to ask founds the group and later peers wait until it has published', () => {
	const group = new MlsGroup();

	expect(group.join('alice', 1000)).toEqual({ role: 'founder' });
	expect(group.join('bob', 1001)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number), founding: true });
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
	expect(group.join('bob', 1000 + FOUNDER_TIMEOUT_MS - 1)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number), founding: true });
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

test('Once the group exists, a GroupInfo comes only with the commit that made its epoch', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');
	expect(group.publish('alice', 0, 'gi0-again')).toBe(false);
	expect(group.publish('bob', 0, 'not-mine')).toBe(false);

	group.removePeer('gone');
	group.commit('bob', 0, 'gi1');

	expect(group.publish('bob', 1, 'replaced')).toBe(false);
	expect(group.join('carol', 2000)).toEqual({ role: 'joiner', epoch: 1, groupInfo: 'gi1' });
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

	group.join('bob', 2000);
	expect(group.commit('bob', 0, 'gi1-b', 2001, 'group-b')).toEqual({ accepted: false, epoch: 0 });
	expect(group.commit('bob', 0, 'gi1', 2002, 'group-a')).toEqual({ accepted: true, epoch: 1 });
	expect(group.join('carol', 3000)).toEqual({ role: 'joiner', epoch: 1, groupInfo: 'gi1' });

	group.reset();
	group.join('dave', 4000);
	expect(group.publish('dave', 0, 'gi0-b', 'group-b')).toBe(true);
});

test('When the founder runs out of time the peer that has waited longest takes over, not a newer one that asks first', () => {
	const group = new MlsGroup();
	const wait = { role: 'wait', retryAfterMs: WAIT_RETRY_MS, founding: true };

	expect(group.join('alice', 1000)).toEqual({ role: 'founder' });
	expect(group.join('bob', 1001)).toEqual(wait);
	expect(group.join('bob', 1000 + FOUNDER_TIMEOUT_MS - 1)).toEqual(wait);
	expect(group.join('mallory', 1000 + FOUNDER_TIMEOUT_MS)).toEqual(wait);
	expect(group.join('bob', 1000 + FOUNDER_TIMEOUT_MS + 1)).toEqual({ role: 'founder' });

	// alice, whose time ran out, is passed over; mallory has waited longer than its new id
	expect(group.join('mallory', 1000 + (2 * FOUNDER_TIMEOUT_MS))).toEqual(wait);
	expect(group.join('mallory-2', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 1)).toEqual(wait);
	expect(group.join('alice', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 1)).toEqual(wait);
	expect(group.join('mallory', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 2)).toEqual({ role: 'founder' });

	// a new id that asks the moment mallory's time runs out is behind carol, who came before it
	expect(group.join('carol', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 3)).toEqual(wait);
	expect(group.join('carol', 1000 + (3 * FOUNDER_TIMEOUT_MS) + 1)).toEqual(wait);
	expect(group.join('mallory-3', 1000 + (3 * FOUNDER_TIMEOUT_MS) + 2)).toEqual(wait);
	expect(group.join('carol', 1000 + (3 * FOUNDER_TIMEOUT_MS) + 3)).toEqual({ role: 'founder' });
});

test('A founder whose time ran out does not found again while another peer waits, so two peers cannot pass the role around', () => {
	const group = new MlsGroup();
	const wait = { role: 'wait', retryAfterMs: WAIT_RETRY_MS, founding: true };

	expect(group.join('alice', 1000)).toEqual({ role: 'founder' });
	expect(group.join('bob', 1000 + FOUNDER_TIMEOUT_MS)).toEqual({ role: 'founder' });
	expect(group.join('carol', 1000 + (2 * FOUNDER_TIMEOUT_MS) - 1)).toEqual(wait);
	expect(group.join('alice', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 1)).toEqual(wait);
	expect(group.join('carol', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 2)).toEqual({ role: 'founder' });
	expect(group.join('bob', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 3)).toEqual(wait);
	expect(group.publish('carol', 0, 'gi0')).toBe(true);
	expect(group.join('alice', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 4)).toEqual({ role: 'joiner', epoch: 0, groupInfo: 'gi0' });
});

test('A peer that stopped asking does not hold up those still waiting, and keeps its place when it asks again', () => {
	const group = new MlsGroup();
	const wait = { role: 'wait', retryAfterMs: WAIT_RETRY_MS, founding: true };

	expect(group.join('alice', 1000)).toEqual({ role: 'founder' });
	expect(group.join('bob', 1001)).toEqual(wait);
	expect(group.join('carol', 1002)).toEqual(wait);
	expect(group.join('carol', 1000 + FOUNDER_TIMEOUT_MS)).toEqual({ role: 'founder' });

	expect(group.join('dave', 1000 + (2 * FOUNDER_TIMEOUT_MS) - 1)).toEqual(wait);
	expect(group.join('bob', 1000 + (2 * FOUNDER_TIMEOUT_MS) - WAITER_STALE_MS + 1)).toEqual(wait);
	expect(group.join('dave', 1000 + (2 * FOUNDER_TIMEOUT_MS))).toEqual(wait);
	expect(group.join('bob', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 1)).toEqual({ role: 'founder' });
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

// alice founds; bob, carol and dave join: epoch 3, four members.
const fourMembers = (): MlsGroup => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');

	for (const [ i, peer ] of [ 'bob', 'carol', 'dave' ].entries()) {
		group.join(peer, 1001 + (2 * i));
		group.commit(peer, i, `gi${i + 1}`, 1002 + (2 * i));
	}

	return group;
};

test('A commit that more than half of the other members report is undone, and only by members other than its sender', () => {
	const group = fourMembers();

	group.join('mallory', 2000);
	expect(group.commit('mallory', 3, 'junk', 2001)).toEqual({ accepted: true, epoch: 4 });

	const junk = group.lastCommitSeq;

	expect(group.reject('mallory', junk, 2002)).toEqual({ rolledBack: false, epoch: 4 });
	expect(group.reject('erin', junk, 2002)).toEqual({ rolledBack: false, epoch: 4 });
	expect(group.reject('alice', junk + 1, 2002)).toEqual({ rolledBack: false, epoch: 4 });
	expect(group.reject('alice', junk, 2002)).toEqual({ rolledBack: false, epoch: 4 });
	expect(group.reject('alice', junk, 2002)).toEqual({ rolledBack: false, epoch: 4 });
	expect(group.reject('bob', junk, 2003)).toEqual({ rolledBack: false, epoch: 4 });
	expect(group.reject('carol', junk, 2004)).toEqual({ rolledBack: true, epoch: 3 });

	expect(group.join('erin', 2005)).toEqual({ role: 'joiner', epoch: 3, groupInfo: 'gi3' });
	expect(group.reject('dave', junk, 2006)).toEqual({ rolledBack: false, epoch: 3 });
});

test('Two commits in a row from one participant are undone together when the members report the first', () => {
	const group = fourMembers();

	group.join('mallory', 2000);
	expect(group.commit('mallory', 3, 'nobody can apply this', 2001)).toEqual({ accepted: true, epoch: 4 });

	const first = group.lastCommitSeq;

	expect(group.join('mallory', 2002)).toEqual({ role: 'joiner', epoch: 4, groupInfo: 'nobody can apply this' });
	expect(group.commit('mallory', 4, 'broken', 2003)).toEqual({ accepted: true, epoch: 5 });

	for (const peer of [ 'alice', 'bob' ])
		expect(group.reject(peer, first, 2004)).toEqual({ rolledBack: false, epoch: 5 });

	expect(group.reject('carol', first, 2005)).toEqual({ rolledBack: true, epoch: 3 });
	expect(group.epoch).toBe(3);
	expect(group.join('erin', 2006)).toEqual({ role: 'joiner', epoch: 3, groupInfo: 'gi3' });

	// The second commit went with the first: reports of it change nothing any more.
	for (const peer of [ 'alice', 'bob', 'carol', 'dave' ])
		expect(group.reject(peer, first + 1, 2007)).toEqual({ rolledBack: false, epoch: 3 });

	expect(group.epoch).toBe(3);
});

test('Late reports of an undone commit do not count against the commit made again at the same epoch', () => {
	const group = fourMembers();

	group.join('erin', 2000);
	group.commit('erin', 3, 'gi4', 2001);
	group.join('mallory', 2002);
	group.commit('mallory', 4, 'junk', 2003);

	const junk = group.lastCommitSeq;

	for (const peer of [ 'alice', 'bob', 'carol' ]) group.reject(peer, junk, 2004);
	expect(group.epoch).toBe(4);

	group.removePeer('frank', 2005);
	expect(group.commit('alice', 4, 'gi5', 2006)).toEqual({ accepted: true, epoch: 5 });

	const honest = group.lastCommitSeq;

	for (const peer of [ 'dave', 'erin' ])
		expect(group.reject(peer, junk, 2007)).toEqual({ rolledBack: false, epoch: 5 });

	expect(group.reject('mallory', honest, 2008)).toEqual({ rolledBack: false, epoch: 5 });
	expect(group.reject('bob', honest, 2008)).toEqual({ rolledBack: false, epoch: 5 });
	expect(group.epoch).toBe(5);
});

test('Only members that were there for a commit report it and count, not those that joined on top of it', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');

	for (const [ i, peer ] of [ 'bob', 'carol' ].entries()) {
		group.join(peer, 1001 + (2 * i));
		group.commit(peer, i, `gi${i + 1}`, 1002 + (2 * i));
	}

	group.join('mallory', 2000);
	expect(group.commit('mallory', 2, 'nobody can apply this', 2001)).toEqual({ accepted: true, epoch: 3 });

	const junk = group.lastCommitSeq;

	for (const [ i, peer ] of [ 'dave', 'erin', 'frank' ].entries()) {
		group.join(peer, 2002 + (2 * i));
		group.commit(peer, 3 + i, `gi${4 + i}`, 2003 + (2 * i));
	}

	expect(group.reject('dave', junk, 2010)).toEqual({ rolledBack: false, epoch: 6 });
	expect(group.reject('alice', junk, 2010)).toEqual({ rolledBack: false, epoch: 6 });
	expect(group.reject('bob', junk, 2011)).toEqual({ rolledBack: true, epoch: 2 });
});

test('Whoever founds a group cannot undo, alone, the commits that add the others', () => {
	const group = new MlsGroup();

	group.join('mallory', 1000);
	group.publish('mallory', 0, 'gi0');
	group.join('alice', 1001);
	expect(group.commit('alice', 0, 'gi1', 1002)).toEqual({ accepted: true, epoch: 1 });
	expect(group.reject('mallory', group.lastCommitSeq, 1003)).toEqual({ rolledBack: false, epoch: 1 });

	group.join('bob', 1004);
	expect(group.commit('bob', 1, 'gi2', 1005)).toEqual({ accepted: true, epoch: 2 });
	expect(group.reject('mallory', group.lastCommitSeq, 1006)).toEqual({ rolledBack: false, epoch: 2 });
	expect(group.join('carol', 1007)).toEqual({ role: 'joiner', epoch: 2, groupInfo: 'gi2' });
});

test('One member alone cannot undo a commit, not even as the only other member left', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');
	group.join('bob', 1001);
	group.commit('bob', 0, 'gi1', 1002);
	group.join('carol', 1003);
	expect(group.commit('carol', 1, 'gi2', 1004)).toEqual({ accepted: true, epoch: 2 });

	const seq = group.lastCommitSeq;

	expect(group.reject('alice', seq, 1005)).toEqual({ rolledBack: false, epoch: 2 });
	group.removePeer('bob', 1006);
	expect(group.reject('alice', seq, 1007)).toEqual({ rolledBack: false, epoch: 2 });
});

test('An undone removal gets its departure back with a fresh date, so it can be committed again at the end of its time', () => {
	const group = new MlsGroup();

	group.join('alice', 1000);
	group.publish('alice', 0, 'gi0');
	group.join('bob', 1001);
	group.commit('bob', 0, 'gi1', 1002);
	group.join('carol', 1003);
	group.commit('carol', 1, 'gi2', 1004);
	group.removePeer('erin', 2000);

	expect(group.commit('bob', 2, 'junk', 2000 + DEPARTURE_COMMIT_MS - 1000)).toEqual({ accepted: true, epoch: 3 });

	const junk = group.lastCommitSeq;

	group.reject('alice', junk, 2000 + DEPARTURE_COMMIT_MS + 500);
	expect(group.reject('carol', junk, 2000 + DEPARTURE_COMMIT_MS + 500)).toEqual({ rolledBack: true, epoch: 2 });
	expect(group.commit('carol', 2, 'gi3', 2000 + DEPARTURE_COMMIT_MS + 500)).toEqual({ accepted: true, epoch: 3 });
});

test('The sender of an undone commit cannot take a departure for a while; an honest member can, and the sender can still rejoin', () => {
	const group = fourMembers();

	group.removePeer('erin', 2000);
	expect(group.commit('dave', 3, 'junk', 2001)).toEqual({ accepted: true, epoch: 4 });

	const junk = group.lastCommitSeq;

	group.reject('alice', junk, 2002);
	expect(group.reject('bob', junk, 2002)).toEqual({ rolledBack: true, epoch: 3 });
	expect(group.commit('dave', 3, 'junk again', 2003)).toEqual({ accepted: false, epoch: 3 });

	expect(group.join('dave', 2004)).toEqual({ role: 'joiner', epoch: 3, groupInfo: 'gi3' });
	expect(group.commit('dave', 3, 'gi4', 2005)).toEqual({ accepted: true, epoch: 4 });
	expect(group.commit('carol', 4, 'gi5', 2006)).toEqual({ accepted: true, epoch: 5 });

	group.removePeer('frank', 2010);
	expect(group.commit('dave', 5, 'gi6', 2011)).toEqual({ accepted: false, epoch: 5 });
	expect(group.commit('dave', 5, 'gi6', 2002 + UNDO_WINDOW_MS)).toEqual({ accepted: true, epoch: 6 });
});

test('A burst of commits from one participant, sent before any report can arrive, is undone together', () => {
	const group = fourMembers();
	let epoch = 3;
	let first = 0;

	for (let i = 0; i < 20; i++) {
		group.join('mallory', 2000 + i);
		expect(group.commit('mallory', epoch, `junk${i}`, 2000 + i)).toEqual({ accepted: true, epoch: epoch + 1 });
		if (i === 0) first = group.lastCommitSeq;
		epoch++;
	}

	for (const peer of [ 'alice', 'bob' ]) group.reject(peer, first, 2100);
	expect(group.reject('carol', first, 2100)).toEqual({ rolledBack: true, epoch: 3 });
	expect(group.join('erin', 2101)).toEqual({ role: 'joiner', epoch: 3, groupInfo: 'gi3' });
});

test('Reports that come after the window change nothing', () => {
	const group = fourMembers();

	group.join('mallory', 2000);
	group.commit('mallory', 3, 'junk', 2001);

	const junk = group.lastCommitSeq;

	for (const peer of [ 'alice', 'bob' ]) group.reject(peer, junk, 2001 + UNDO_WINDOW_MS);
	expect(group.reject('carol', junk, 2001 + UNDO_WINDOW_MS)).toEqual({ rolledBack: false, epoch: 4 });
});

test('Past the budget a new commit is refused rather than an old one forgotten, joiners wait, and both go on after the window', () => {
	const group = fourMembers();
	const big = (tag: string): string => tag.padEnd((UNDO_BUDGET_BYTES / 2) + 1, 'x');

	group.join('mallory', 2000);
	expect(group.commit('mallory', 3, big('a'), 2001)).toEqual({ accepted: true, epoch: 4 });
	group.join('mallory', 2002);
	expect(group.commit('mallory', 4, big('b'), 2003)).toEqual({ accepted: true, epoch: 5 });

	const second = group.lastCommitSeq;

	expect(group.join('erin', 2004)).toEqual({ role: 'wait', retryAfterMs: WAIT_RETRY_MS });
	expect(group.joinAnswerLength('erin', 2004)).toBe(0);
	group.removePeer('frank', 2004);
	expect(group.commit('mallory', 5, big('c'), 2005)).toEqual({ accepted: false, epoch: 5 });

	for (const peer of [ 'alice', 'bob' ]) group.reject(peer, second, 2006);
	expect(group.reject('carol', second, 2006)).toEqual({ rolledBack: true, epoch: 4 });

	expect(group.join('erin', 2003 + UNDO_WINDOW_MS)).toEqual({ role: 'joiner', epoch: 4, groupInfo: big('a') });
	expect(group.commit('erin', 4, 'gi5', 2003 + UNDO_WINDOW_MS)).toEqual({ accepted: true, epoch: 5 });
});

test('A founder whose time ran out founds again when nobody else is waiting', () => {
	const group = new MlsGroup();

	expect(group.join('alice', 1000)).toEqual({ role: 'founder' });
	expect(group.join('bob', 1000 + FOUNDER_TIMEOUT_MS)).toEqual({ role: 'founder' });
	expect(group.join('alice', 1000 + FOUNDER_TIMEOUT_MS + 1)).toEqual({ role: 'wait', retryAfterMs: expect.any(Number), founding: true });

	group.removePeer('bob', 1000 + FOUNDER_TIMEOUT_MS + 2);

	expect(group.join('alice', 1000 + FOUNDER_TIMEOUT_MS + 3)).toEqual({ role: 'founder' });
	expect(group.join('carol', 1000 + (2 * FOUNDER_TIMEOUT_MS) + 3)).toEqual({ role: 'founder' });
	expect(group.join('alice', 1000 + (3 * FOUNDER_TIMEOUT_MS) + 3)).toEqual({ role: 'founder' });
});
