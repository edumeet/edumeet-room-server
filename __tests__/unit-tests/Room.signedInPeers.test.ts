import 'jest';
import Room from '../../src/Room';
import { Peer } from '../../src/Peer';
import MediaService from '../../src/MediaService';
import { Account, SIGNED_IN_DELAY, asAccounts } from '../../src/SignedInPeers';
import { Permission, addRoomOwner, removeRoomOwner, updatePeerPermissions } from '../../src/common/authorization';
import { ManagedRole, ManagedRoomOwner } from '../../src/common/types';

type Entry = { peerId: string; accountName?: string };

const names: Record<string, Account> = {
	'1': { name: 'Olga Owner', admin: false },
	'2': { name: 'Kate Account', admin: false },
	'3': { name: 'Tom Account', admin: false },
	'9': { name: 'Adam Admin', admin: true },
};

const created: Peer[] = [];
const rooms: Room[] = [];

const makePeer = (id: string, managedId?: string, headless = false): Peer => {
	const peer = new Peer({ id, sessionId: 's', reconnectKey: 'k', displayName: id, managedId, headless });

	jest.spyOn(peer, 'notify').mockImplementation(() => undefined);
	jest.spyOn(peer, 'notifyOnce').mockImplementation(() => undefined);
	created.push(peer);

	return peer;
};

const makeRoom = ({ managed = true, owners = [ '1' ], defaults = [] as string[] } = {}) => {
	const room = new Room({ id: 'r', tenantId: 1, mediaService: {} as unknown as MediaService });
	const loadAccounts = jest.fn(async (userIds: string[]) => new Map(userIds.flatMap((id) => (names[id] ? [ [ id, names[id] ] as const ] : []))));

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	jest.spyOn(room as any, 'assignRouter').mockResolvedValue(undefined);
	room.locked = false;
	room.defaultRole = { id: '5', permissions: defaults.map((name) => ({ name })) } as unknown as ManagedRole;
	if (managed) {
		room.managedId = '7';
		room.owners = owners.map((userId, i) => ({ id: String(i), roomId: '7', userId } as unknown as ManagedRoomOwner));
		room.loadAccounts = loadAccounts;
	}
	room.resolveRoomReady();
	rooms.push(room);

	return { room, loadAccounts };
};

const enter = async (room: Room, ...peers: Peer[]): Promise<void> => {
	for (const peer of peers) {
		await room.addPeer(peer);
		if (room.pendingPeers.items.includes(peer)) room.joinPeer(peer);
	}
};

const pass = async (times = 3) => {
	for (let i = 0; i < times; i++) await jest.advanceTimersByTimeAsync(SIGNED_IN_DELAY);
};

const sent = (peer: Peer) => (peer.notifyOnce as jest.Mock).mock.calls
	.map(([ n ]) => n)
	.filter(({ method }) => method === 'signedInPeers')
	.map(({ data }) => data as { peers: Entry[]; removed: string[] });

const shown = (peer: Peer): Record<string, string | undefined> => {
	const state = new Map<string, string | undefined>();

	for (const { peers, removed } of sent(peer)) {
		peers.forEach(({ peerId, accountName }) => state.set(peerId, accountName));
		removed.forEach((peerId) => state.delete(peerId));
	}

	return Object.fromEntries(state);
};

beforeEach(() => {
	jest.useFakeTimers({ doNotFake: [ 'nextTick', 'setImmediate', 'queueMicrotask' ] });
});

afterEach(() => {
	for (const peer of created.splice(0)) if (!peer.closed) peer.close();
	for (const room of rooms.splice(0)) room.close();
	jest.useRealTimers();
	jest.restoreAllMocks();
});

describe('who is told that a participant is signed in', () => {
	test('who may let people in sees it without names, everybody else is told nothing', async () => {
		const { room, loadAccounts } = makeRoom();
		const helper = makePeer('helper');
		const kate = makePeer('kate', '2');
		const guest = makePeer('guest');

		await enter(room, helper, kate, guest);
		helper.permissions = [ Permission.PROMOTE_PEER ];
		await pass();

		expect(shown(helper)).toEqual({ kate: undefined });
		expect(sent(kate)).toEqual([]);
		expect(sent(guest)).toEqual([]);
		expect(loadAccounts).not.toHaveBeenCalled();
	});

	test('a default role that lets people in shows it to everybody who holds it', async () => {
		const { room } = makeRoom({ defaults: [ Permission.PROMOTE_PEER ] });
		const kate = makePeer('kate', '2');
		const guest = makePeer('guest');

		await enter(room, kate, guest);
		await pass();

		expect(shown(guest)).toEqual({ kate: undefined });
	});

	test('the moderator of a room without owners sees it without names', async () => {
		const { room } = makeRoom({ managed: false });
		const first = makePeer('first');
		const kate = makePeer('kate', '2');

		await enter(room, first, kate);
		await pass();

		expect(shown(first)).toEqual({ kate: undefined });
		expect(sent(kate)).toEqual([]);
	});

	test('bots are neither shown nor told', async () => {
		const { room } = makeRoom({ defaults: [ Permission.PROMOTE_PEER ] });
		const owner = makePeer('owner', '1');
		const bot = makePeer('bot', '3', true);

		await enter(room, owner, bot);
		bot.permissions = [ Permission.PROMOTE_PEER ];
		await pass();

		expect(shown(owner)).not.toHaveProperty('bot');
		expect(sent(bot)).toEqual([]);
	});
});

describe('whose account names an owner sees', () => {
	test.each([
		[ 'none while the tenant hides user details', {}, '1', undefined ],
		[ 'all when the tenant shows user details', { showsUserDetails: true }, '1', 'Kate Account' ],
		[ 'all when the room keeps an attendance list', { attendanceDays: 180 }, '1', 'Kate Account' ],
		[ 'all when the owner is an admin', {}, '9', 'Kate Account' ],
	])('%s', async (_name, settings, ownerId, expected) => {
		const { room } = makeRoom({ owners: [ ownerId ] });

		Object.assign(room, settings);
		const owner = makePeer('owner', ownerId);

		await enter(room, owner, makePeer('kate', '2'));
		await pass();

		expect(shown(owner)).toHaveProperty('kate', expected);
	});

	test('are not even read for people whose names no owner may see', async () => {
		const { room, loadAccounts } = makeRoom();

		await enter(room, makePeer('owner', '1'), makePeer('kate', '2'), makePeer('tom', '3'));
		await pass();

		expect(loadAccounts.mock.calls).toEqual([ [ [ '1' ] ] ]);
	});

	test('nobody who is not an owner, whatever the tenant shows', async () => {
		const { room } = makeRoom({ defaults: [ Permission.PROMOTE_PEER ] });

		room.showsUserDetails = true;
		room.attendanceDays = 180;
		const owner = makePeer('owner', '1');
		const admin = makePeer('admin', '9');

		await enter(room, owner, admin, makePeer('kate', '2'));
		await pass();

		expect(shown(admin)).toEqual({ owner: undefined, admin: undefined, kate: undefined });
	});

	test('come and go with the ownership', async () => {
		const { room } = makeRoom({ owners: [], defaults: [ Permission.PROMOTE_PEER ] });
		const tom = makePeer('tom', '3');
		const ownership = { id: '4', roomId: '7', userId: '3' } as unknown as ManagedRoomOwner;

		room.showsUserDetails = true;
		await enter(room, tom, makePeer('kate', '2'));
		await pass();
		expect(shown(tom).kate).toBeUndefined();

		addRoomOwner(room, ownership);
		await pass();
		expect(shown(tom).kate).toBe('Kate Account');

		removeRoomOwner(room, ownership);
		await pass();
		expect(shown(tom)).toEqual({ tom: undefined, kate: undefined });
	});

	test('are read once for each account and never hold up a join', async () => {
		const { room, loadAccounts } = makeRoom();
		let answer: (() => void) | undefined;

		room.showsUserDetails = true;
		loadAccounts.mockImplementationOnce((userIds) => new Promise((resolve) => {
			answer = () => resolve(new Map(userIds.map((id) => [ id, names[id] ])));
		}));
		const owner = makePeer('owner', '1');

		await enter(room, owner, makePeer('kate', '2'));
		await pass();
		expect(shown(owner)).toEqual({ owner: undefined, kate: undefined });

		await enter(room, makePeer('tom', '3'));
		await pass();
		expect(loadAccounts).toHaveBeenCalledTimes(1);

		answer?.();
		await pass();
		expect(shown(owner)).toEqual({ owner: 'Olga Owner', kate: 'Kate Account', tom: 'Tom Account' });
		expect(loadAccounts.mock.calls).toEqual([ [ [ '1', '2' ] ], [ [ '3' ] ] ]);
	});

	test('a failed read leaves the icon and is tried again at the next change', async () => {
		const { room, loadAccounts } = makeRoom();

		room.showsUserDetails = true;
		loadAccounts.mockRejectedValueOnce(new Error('management server down'));
		const owner = makePeer('owner', '1');

		await enter(room, owner, makePeer('kate', '2'));
		await pass();
		expect(shown(owner)).toHaveProperty('kate', undefined);
		expect(loadAccounts).toHaveBeenCalledTimes(1);

		await enter(room, makePeer('guest'));
		await pass();
		expect(shown(owner)).toEqual({ owner: 'Olga Owner', kate: 'Kate Account' });
	});

	test('an account that is not found is not asked for again', async () => {
		const { room, loadAccounts } = makeRoom();

		room.showsUserDetails = true;
		const owner = makePeer('owner', '1');

		await enter(room, owner, makePeer('ghost', '77'));
		await pass();
		await enter(room, makePeer('guest'));
		await pass();

		expect(shown(owner)).toEqual({ owner: 'Olga Owner', ghost: undefined });
		expect(loadAccounts).toHaveBeenCalledTimes(1);
	});
});

describe('changes during the meeting', () => {
	test('signing in and out shows and hides it', async () => {
		const { room } = makeRoom();

		room.showsUserDetails = true;
		const owner = makePeer('owner', '1');
		const kate = makePeer('kate');

		await enter(room, owner, kate);
		await pass();
		expect(shown(owner)).not.toHaveProperty('kate');

		kate.setManagedId('2');
		updatePeerPermissions(room, kate);
		await pass();
		expect(shown(owner)).toHaveProperty('kate', 'Kate Account');

		kate.setManagedId(undefined);
		updatePeerPermissions(room, kate);
		await pass();
		expect(shown(owner)).not.toHaveProperty('kate');
	});

	test('somebody in the lobby is shown, and stays shown when let in', async () => {
		const { room } = makeRoom();
		const owner = makePeer('owner', '1');
		const kate = makePeer('kate', '2');

		await enter(room, owner);
		room.locked = true;
		await enter(room, kate);
		expect(room.lobbyPeers.items).toContain(kate);
		await pass();
		expect(shown(owner)).toHaveProperty('kate');
		expect(sent(kate)).toEqual([]);

		const before = sent(owner).length;

		room.promotePeer(kate);
		await jest.advanceTimersByTimeAsync(0);
		room.joinPeer(kate);
		await pass();
		expect(shown(owner)).toHaveProperty('kate');
		expect(sent(owner)).toHaveLength(before);
	});

	test('somebody who leaves is taken out, and the list goes with the right to see it', async () => {
		const { room } = makeRoom();
		const helper = makePeer('helper');
		const kate = makePeer('kate', '2');

		await enter(room, helper, kate, makePeer('tom', '3'));
		helper.permissions = [ Permission.PROMOTE_PEER ];
		await pass();
		expect(Object.keys(shown(helper)).sort()).toEqual([ 'kate', 'tom' ]);

		kate.close();
		await pass();
		expect(Object.keys(shown(helper))).toEqual([ 'tom' ]);

		helper.permissions = [];
		await pass();
		expect(shown(helper)).toEqual({});
	});

	test('a burst of joins is one message, and nothing is sent when nothing changed', async () => {
		const { room } = makeRoom();
		const owner = makePeer('owner', '1');

		await enter(room, owner, makePeer('kate', '2'), makePeer('tom', '3'));
		expect(sent(owner)).toEqual([]);
		await pass();
		expect(sent(owner)).toHaveLength(1);

		await enter(room, makePeer('guest'));
		await pass();
		expect(sent(owner)).toHaveLength(1);
	});

	test('a reconnected viewer is told everything again', async () => {
		const { room } = makeRoom();
		const owner = makePeer('owner', '1');

		await enter(room, owner, makePeer('kate', '2'));
		await pass();
		(owner.notifyOnce as jest.Mock).mockClear();

		room.reconnectPeer(owner);
		await pass();
		expect(Object.keys(shown(owner)).sort()).toEqual([ 'kate', 'owner' ]);
	});

	test('a closed room sends and reads nothing more', async () => {
		const { room, loadAccounts } = makeRoom();
		const owner = makePeer('owner', '1');

		await enter(room, owner, makePeer('kate', '2'));
		room.close();
		await pass();

		expect(sent(owner)).toEqual([]);
		expect(loadAccounts).not.toHaveBeenCalled();
	});
});

describe('asAccounts()', () => {
	test('reads names and admins, with ids as strings or numbers', () => {
		expect([ ...asAccounts({ data: [
			{ id: 1, name: ' Kate Account ', tenantId: 1, tenantAdmin: false, tenantOwner: false },
			{ id: '2', name: null, tenantId: '1', tenantAdmin: true, tenantOwner: false },
			{ id: 3, name: 'Tom Account', tenantId: 1, tenantAdmin: false, tenantOwner: true },
			{ id: 4, name: 'Super Admin', tenantId: null, roles: [ 'super-admin' ] },
			{ id: 5, name: 'Super Admin in a tenant', tenantId: 1, roles: '["super-admin"]' },
			{ id: 6, name: 'No tenant', tenantId: null, roles: null },
		] }) ]).toEqual([
			[ '1', { name: 'Kate Account', admin: false } ],
			[ '2', { name: '', admin: true } ],
			[ '3', { name: 'Tom Account', admin: true } ],
			[ '4', { name: 'Super Admin', admin: true } ],
			[ '5', { name: 'Super Admin in a tenant', admin: true } ],
			[ '6', { name: 'No tenant', admin: false } ],
		]);
		expect(asAccounts([ { id: 5, name: 'Olga Owner', tenantId: 1 } ]).get('5')).toEqual({ name: 'Olga Owner', admin: false });
		expect(asAccounts(undefined).size).toBe(0);
	});
});
