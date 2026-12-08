import 'jest';

jest.mock('../../src/common/token', () => ({
	verifyPeer: (token?: string) => token || undefined
}));

import Room from '../../src/Room';
import { Peer, PeerContext } from '../../src/Peer';
import MediaService from '../../src/MediaService';
import { Permission, addGroupUser, addRoomGroupRole, allPermissions, removeGroup, removeGroupUser } from '../../src/common/authorization';
import { ManagedGroup, ManagedGroupRole, ManagedGroupUser, ManagedRole } from '../../src/common/types';
import { createPeerMiddleware } from '../../src/middlewares/peerMiddleware';
import { createLobbyPeerMiddleware } from '../../src/middlewares/lobbyPeerMiddleware';

// eslint-disable-next-line no-unused-vars
type Admission = { allowPeer: (peer: Peer) => void, parkPeer: (peer: Peer) => void };
// eslint-disable-next-line no-unused-vars
type GroupLookup = (userId: string) => Promise<string[]>;
// eslint-disable-next-line no-unused-vars
type Answer = (groupIds: string[]) => void;

const role = (id: number, permissions: string[]) => ({
	id,
	name: `role ${id}`,
	tenantId: '1',
	permissions: permissions.map((name) => ({ name }))
} as unknown as ManagedRole);

const MODERATOR = role(5, [ Permission.BYPASS_ROOM_LOCK, Permission.PROMOTE_PEER ]);
const CLOSER = role(6, [ Permission.MODERATE_ROOM ]);

const groupRole = (groupId: string, given = MODERATOR): ManagedGroupRole => ({
	id: Number(groupId),
	roomId: '7',
	groupId,
	roleId: String(given.id),
	role: given
});

const created: Array<{ closed: boolean, close: () => void }> = [];

const makeRoom = (groupRoles: ManagedGroupRole[], loadGroupIds?: GroupLookup) => {
	const room = new Room({ id: 'r', tenantId: 1, mediaService: {} as unknown as MediaService });
	const admission = room as unknown as Admission;

	room.managedId = '7';
	room.locked = true;
	room.groupRoles = groupRoles;
	room.loadGroupIds = loadGroupIds ? jest.fn(loadGroupIds) : undefined;
	const allowPeer = jest.spyOn(admission, 'allowPeer').mockImplementation(() => undefined);
	const parkPeer = jest.spyOn(admission, 'parkPeer').mockImplementation(() => undefined);

	room.resolveRoomReady();
	created.push(room);

	return { room, allowPeer, parkPeer };
};

const makePeer = (managedId?: string, permissions?: string[]): Peer => {
	const peer = new Peer({ id: `p-${Math.random()}`, sessionId: 's', reconnectKey: 'k', managedId, permissions });

	jest.spyOn(peer, 'notify').mockImplementation(() => undefined);
	created.push(peer);

	return peer;
};

const membership = (groups: Record<string, string[]>): GroupLookup => async (userId) => [ ...(groups[userId] ?? []) ];

const pending = () => {
	let answer: Answer = () => undefined;
	const lookup: GroupLookup = () => new Promise((resolve) => { answer = resolve; });

	return { lookup, answer: (groupIds: string[]) => answer(groupIds) };
};

const updateToken = (peer: Peer, token?: string) => ({
	peer,
	message: { method: 'updateToken', data: { token } },
	handled: false
} as unknown as PeerContext);

const settle = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
	for (const item of created.splice(0)) if (!item.closed) item.close();
	jest.restoreAllMocks();
});

describe('Room.addPeer() with group roles', () => {
	it('gives a member the role of the group and lets them past the lock', async () => {
		const { room, allowPeer, parkPeer } = makeRoom([ groupRole('3') ], membership({ '6': [ '3' ] }));
		const peer = makePeer('6');

		await room.addPeer(peer);

		expect(room.loadGroupIds).toHaveBeenCalledWith('6');
		expect(peer.groupIds).toEqual([ '3' ]);
		expect(peer.hasPermission(Permission.BYPASS_ROOM_LOCK)).toBe(true);
		expect(allowPeer).toHaveBeenCalledWith(peer);
		expect(parkPeer).not.toHaveBeenCalled();
	});

	it('leaves a signed-in user outside the groups in the lobby', async () => {
		const { room, allowPeer, parkPeer } = makeRoom([ groupRole('3') ], membership({ '6': [ '9' ] }));
		const peer = makePeer('6');

		await room.addPeer(peer);

		expect(peer.hasPermission(Permission.BYPASS_ROOM_LOCK)).toBe(false);
		expect(parkPeer).toHaveBeenCalledWith(peer);
		expect(allowPeer).not.toHaveBeenCalled();
	});

	it('lets the peer wait in the lobby without group roles when the groups cannot be read', async () => {
		const { room, allowPeer, parkPeer } = makeRoom([ groupRole('3') ], async () => {
			throw new Error('management server down');
		});
		const peer = makePeer('6');

		await room.addPeer(peer);

		expect(peer.closed).toBe(false);
		expect(peer.groupIds).toEqual([]);
		expect(peer.hasPermission(Permission.BYPASS_ROOM_LOCK)).toBe(false);
		expect(parkPeer).toHaveBeenCalledWith(peer);
		expect(allowPeer).not.toHaveBeenCalled();
	});

	it('reads no groups in a room without group roles', async () => {
		const { room, parkPeer } = makeRoom([], membership({ '6': [ '3' ] }));
		const peer = makePeer('6');

		await room.addPeer(peer);

		expect(room.loadGroupIds).not.toHaveBeenCalled();
		expect(parkPeer).toHaveBeenCalledWith(peer);
	});

	it('reads no groups for a guest', async () => {
		const { room, parkPeer } = makeRoom([ groupRole('3') ], membership({ '6': [ '3' ] }));
		const peer = makePeer();

		await room.addPeer(peer);

		expect(room.loadGroupIds).not.toHaveBeenCalled();
		expect(parkPeer).toHaveBeenCalledWith(peer);
	});

	it('neither admits nor parks a peer that left while its groups were read', async () => {
		const { lookup, answer } = pending();
		const { room, allowPeer, parkPeer } = makeRoom([ groupRole('3') ], lookup);
		const peer = makePeer('6');

		room.peers.add(makePeer('8'));
		const adding = room.addPeer(peer);

		await settle();
		peer.close();
		answer([ '3' ]);
		await adding;

		expect(room.closed).toBe(false);
		expect(allowPeer).not.toHaveBeenCalled();
		expect(parkPeer).not.toHaveBeenCalled();
	});

	it('hands back cached permissions on a reconnect when nothing was taken away meanwhile', async () => {
		const { room, allowPeer } = makeRoom([ groupRole('3') ], membership({ '6': [] }));
		const peer = makePeer('6', allPermissions);

		await room.addPeer(peer, true);

		expect(peer.hasPermission(Permission.MODERATE_ROOM)).toBe(true);
		expect(allowPeer).toHaveBeenCalledWith(peer);
	});

	it('does not hand back cached permissions taken away while the groups were read', async () => {
		const { lookup, answer } = pending();
		const { room, allowPeer, parkPeer } = makeRoom([ groupRole('3') ], lookup);
		const peer = makePeer('6', allPermissions);
		const adding = room.addPeer(peer, true);

		await settle();
		room.permissionsRevision++;
		answer([]);
		await adding;

		expect(peer.hasPermission(Permission.MODERATE_ROOM)).toBe(false);
		expect(parkPeer).toHaveBeenCalledWith(peer);
		expect(allowPeer).not.toHaveBeenCalled();
	});
});

describe('signing in or out with group roles', () => {
	it('answers the request before the groups are read', async () => {
		const { lookup } = pending();
		const { room } = makeRoom([ groupRole('3') ], lookup);
		const peer = makePeer();
		const context = updateToken(peer, '6');

		room.peers.add(peer);
		await createPeerMiddleware({ room })(context, jest.fn());

		expect(context.handled).toBe(true);
		expect(room.loadGroupIds).toHaveBeenCalledWith('6');
	});

	it('admits a member who signs in while waiting in the lobby', async () => {
		const { room } = makeRoom([ groupRole('3') ], membership({ '6': [ '3' ] }));
		const promotePeer = jest.spyOn(room, 'promotePeer').mockImplementation(() => undefined);
		const peer = makePeer();

		room.lobbyPeers.add(peer);
		await createLobbyPeerMiddleware({ room })(updateToken(peer, '6'), jest.fn());
		await settle();

		expect(peer.groupIds).toEqual([ '3' ]);
		expect(peer.hasPermission(Permission.BYPASS_ROOM_LOCK)).toBe(true);
		expect(promotePeer).toHaveBeenCalledWith(peer);
	});

	it('does not admit again a peer that a moderator admitted while its groups were read', async () => {
		const { lookup, answer } = pending();
		const { room } = makeRoom([ groupRole('3') ], lookup);
		const promotePeer = jest.spyOn(room, 'promotePeer').mockImplementation(() => undefined);
		const peer = makePeer();

		room.lobbyPeers.add(peer);
		await createLobbyPeerMiddleware({ room })(updateToken(peer, '6'), jest.fn());
		room.lobbyPeers.remove(peer);
		answer([ '3' ]);
		await settle();

		expect(peer.hasPermission(Permission.BYPASS_ROOM_LOCK)).toBe(true);
		expect(promotePeer).not.toHaveBeenCalled();
	});

	it('gives a member the group role on signing in during the meeting and takes it back on signing out', async () => {
		const { room } = makeRoom([ groupRole('3') ], membership({ '6': [ '3' ] }));
		const middleware = createPeerMiddleware({ room });
		const peer = makePeer();

		room.peers.add(peer);
		await middleware(updateToken(peer, '6'), jest.fn());
		await settle();

		expect(peer.hasPermission(Permission.PROMOTE_PEER)).toBe(true);

		await middleware(updateToken(peer), jest.fn());

		expect(peer.groupIds).toEqual([]);
		expect(peer.hasPermission(Permission.PROMOTE_PEER)).toBe(false);
	});

	it('keeps the group role and the rights given in the meeting when the token of the same user is renewed', async () => {
		const { room } = makeRoom([ groupRole('3') ], membership({ '6': [ '3' ] }));
		const middleware = createPeerMiddleware({ room });
		const peer = makePeer();

		room.peers.add(peer);
		await middleware(updateToken(peer, '6'), jest.fn());
		await settle();
		peer.permissions = [ ...peer.permissions, Permission.SHARE_SCREEN ];

		await middleware(updateToken(peer, '6'), jest.fn());
		await settle();

		expect(room.loadGroupIds).toHaveBeenCalledTimes(1);
		expect(peer.hasPermission(Permission.PROMOTE_PEER)).toBe(true);
		expect(peer.hasPermission(Permission.SHARE_SCREEN)).toBe(true);
	});

	it('keeps the rights given in a room without group roles when the token of the same user is renewed', async () => {
		const { room } = makeRoom([]);
		const peer = makePeer('6', [ Permission.SHARE_SCREEN ]);

		room.peers.add(peer);
		await createPeerMiddleware({ room })(updateToken(peer, '6'), jest.fn());

		expect(peer.hasPermission(Permission.SHARE_SCREEN)).toBe(true);
	});
});

describe('group roles added during the meeting', () => {
	it('reads the groups of everyone in the room on the first group role and gives the role to its members only', async () => {
		const { room } = makeRoom([], membership({ '6': [ '3' ], '8': [] }));
		const member = makePeer('6');
		const other = makePeer('8');

		room.peers.add(member, other);
		other.permissions = [ Permission.SHARE_SCREEN ];

		addRoomGroupRole(room, groupRole('3'));
		await settle();

		expect(room.loadGroupIds).toHaveBeenCalledWith('6');
		expect(room.loadGroupIds).toHaveBeenCalledWith('8');
		expect(member.hasPermission(Permission.BYPASS_ROOM_LOCK)).toBe(true);
		expect(other.permissions).toEqual([ Permission.SHARE_SCREEN ]);
	});

	it('gives a second group role added while the groups are read to its members', async () => {
		const { lookup, answer } = pending();
		const { room } = makeRoom([], lookup);
		const peer = makePeer('6');

		room.peers.add(peer);
		addRoomGroupRole(room, groupRole('3'));
		addRoomGroupRole(room, groupRole('4', CLOSER));
		answer([ '4' ]);
		await settle();

		expect(peer.hasPermission(Permission.MODERATE_ROOM)).toBe(true);
		expect(peer.hasPermission(Permission.BYPASS_ROOM_LOCK)).toBe(false);
	});

	it('takes the role back when the read says the peer is not in the group after all', async () => {
		const { room } = makeRoom([], membership({ '6': [] }));
		const peer = makePeer('6');

		peer.groupIds = [ '3' ];
		room.peers.add(peer);
		addRoomGroupRole(room, groupRole('3'));

		expect(peer.hasPermission(Permission.BYPASS_ROOM_LOCK)).toBe(true);

		await settle();

		expect(peer.groupIds).toEqual([]);
		expect(peer.hasPermission(Permission.BYPASS_ROOM_LOCK)).toBe(false);
	});

	it('keeps the groups a peer is known to be in when the read fails', async () => {
		const { room } = makeRoom([], async () => {
			throw new Error('management server down');
		});
		const peer = makePeer('6');

		peer.groupIds = [ '3' ];
		room.peers.add(peer);
		addRoomGroupRole(room, groupRole('3'));
		await settle();

		expect(peer.groupIds).toEqual([ '3' ]);
		expect(peer.hasPermission(Permission.BYPASS_ROOM_LOCK)).toBe(true);
	});

	it('leaves the rights alone when a group without a role here is deleted, and takes the role of a deleted group back', () => {
		const { room } = makeRoom([ groupRole('3') ]);
		const peer = makePeer('6', [ Permission.BYPASS_ROOM_LOCK, Permission.PROMOTE_PEER, Permission.SHARE_AUDIO ]);

		peer.groupIds = [ '3', '9' ];
		room.peers.add(peer);

		removeGroup(room, { id: 9, name: 'old course', description: '' } as unknown as ManagedGroup);

		expect(peer.groupIds).toEqual([ '3' ]);
		expect(peer.hasPermission(Permission.SHARE_AUDIO)).toBe(true);

		removeGroup(room, { id: 3, name: 'staff', description: '' } as unknown as ManagedGroup);

		expect(peer.groupIds).toEqual([]);
		expect(peer.hasPermission(Permission.PROMOTE_PEER)).toBe(false);
	});

	it('follows memberships of groups without a role here, so a later role goes by the current ones', async () => {
		const { room } = makeRoom([ groupRole('3') ], membership({}));
		const left = makePeer('6');
		const joined = makePeer('8');

		left.groupIds = [ '3', '5' ];
		joined.groupIds = [ '3' ];
		room.peers.add(left, joined);

		removeGroupUser(room, { id: 1, groupId: '5', userId: '6' } as ManagedGroupUser);
		addGroupUser(room, { id: 2, groupId: '5', userId: '8' } as ManagedGroupUser);
		addRoomGroupRole(room, groupRole('5', CLOSER));

		expect(left.groupIds).toEqual([ '3' ]);
		expect(left.hasPermission(Permission.MODERATE_ROOM)).toBe(false);
		expect(joined.hasPermission(Permission.MODERATE_ROOM)).toBe(true);
	});
});
