import 'jest';
import { List } from 'edumeet-common';

// The management server hands out its bigint ids as strings on PostgreSQL and as numbers on
// MySQL and MariaDB. Every grant and every revocation has to work with both.
type FakeService = { find: jest.Mock; get: jest.Mock; create: jest.Mock; on: jest.Mock };

const mockServices: Record<string, FakeService> = {};

jest.mock('socket.io-client', () => ({
	__esModule: true,
	default: () => ({ on: jest.fn(), io: { on: jest.fn() }, connect: jest.fn(), disconnect: jest.fn() })
}));
jest.mock('@feathersjs/socketio-client', () => ({ __esModule: true, default: () => () => undefined }));
jest.mock('@feathersjs/authentication-client', () => ({ __esModule: true, default: () => () => undefined }));
jest.mock('@feathersjs/feathers', () => {
	const client = {
		configure: () => client,
		service: (name: string) => {
			mockServices[name] ??= {
				find: jest.fn(async () => ({ total: 0, data: [] })),
				get: jest.fn(async () => undefined),
				create: jest.fn(async () => undefined),
				on: jest.fn().mockReturnThis()
			};

			return mockServices[name];
		},
		logout: async () => undefined
	};

	return { feathers: () => client };
});

import ManagementService from '../../src/ManagementService';
import MediaService from '../../src/MediaService';
import Room from '../../src/Room';
import { Peer } from '../../src/Peer';
import { allPermissions } from '../../src/common/authorization';

// The ids of a payload as the database hands them out.
// eslint-disable-next-line no-unused-vars
const databases: Array<[ string, (id: number) => number | string ]> = [
	[ 'PostgreSQL (ids as strings)', (id) => String(id) ],
	[ 'MySQL/MariaDB (ids as numbers)', (id) => id ]
];

const closeAfter: ManagementService[] = [];

afterEach(() => {
	closeAfter.splice(0).forEach((m) => m.close());
	Object.values(mockServices).forEach((s) => s.on.mockClear());
});

const makePeer = (managedId: string): Peer => {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const peer: any = { managedId, groupIds: [], permissions: [], notify: jest.fn() };

	peer.hasPermission = (p: string) => peer.permissions.includes(p);

	return peer as Peer;
};

// A live managed room with id 1 holding one signed-in peer, user 7.
const setup = () => {
	const peer = makePeer('7');
	const peers = List<Peer>();

	peers.add(peer);

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const room: any = {
		id: 'room',
		name: 'room',
		managedId: '1',
		// A number on every database: ServerManager takes it from tenantFQDNs with Number().
		tenantId: 1,
		closed: false,
		owners: [],
		userRoles: [],
		groupRoles: [],
		defaultRole: undefined,
		defaultRoleFromTenant: false,
		peers,
		pendingPeers: List<Peer>(),
		lobbyPeers: List<Peer>(),
		participants: [ peer ],
		permissionsRevision: 0,
		signedInPeers: { changed: jest.fn() },
		promotePeer: jest.fn(),
		close: jest.fn(() => {
			room.closed = true;
		}),
		notifyPeers: jest.fn(),
		getPeersByManagedId: (id: string) => [ peer ].filter((p) => p.managedId === id),
		getPeersByGroupId: (id: string) => [ peer ].filter((p) => p.groupIds.includes(id))
	};
	// As in ServerManager: every live room by tenant and name, the managed ones also by id.
	const managedRooms = new Map<string, Room>([ [ '1', room as Room ] ]);
	const managementService = new ManagementService({
		managedRooms,
		rooms: new Map<string, Room>([ [ '1/room', room as Room ] ]),
		managedPeers: new Map(),
		mediaService: {} as unknown as MediaService
	});

	managementService.resolveReady();
	closeAfter.push(managementService);

	// What the management server sends for an event of a service.
	const emit = (service: string, event: string, data: unknown) => {
		const calls = mockServices[service].on.mock.calls.filter(([ name ]) => name === event);

		expect(calls.length).toBeGreaterThan(0);
		calls.forEach(([ , listener ]) => listener(data));
	};

	return { room, peer, emit, managementService };
};

describe.each(databases)('management events with %s', (_name, id) => {
	const role = () => ({ id: id(5), name: 'participant', description: '', tenantId: id(1), permissions: [ { id: id(1), name: 'SEND_CHAT', description: '' } ] });

	test('a room owner gets every permission and is removed again', () => {
		const { room, peer, emit } = setup();
		const owner = { id: id(2), roomId: id(1), userId: id(7) };

		emit('roomOwners', 'created', owner);
		expect(new Set(peer.permissions)).toEqual(new Set(allPermissions));

		expect(room.owners).toHaveLength(1);

		emit('roomOwners', 'removed', owner);
		expect(room.owners).toEqual([]);
	});

	test('a user role gives its permissions, follows its role permissions and goes with its role', () => {
		const { room, peer, emit } = setup();
		const userRole = { id: id(3), roomId: id(1), userId: id(7), roleId: id(5), role: role() };
		const screen = { id: id(9), roleId: id(5), permissionId: id(2), permission: { id: id(2), name: 'SHARE_SCREEN', description: '' } };

		emit('roomUserRoles', 'created', userRole);
		expect(peer.permissions).toEqual([ 'SEND_CHAT' ]);

		emit('rolePermissions', 'created', screen);
		expect(new Set(peer.permissions)).toEqual(new Set([ 'SEND_CHAT', 'SHARE_SCREEN' ]));

		emit('rolePermissions', 'removed', screen);
		expect(peer.permissions).toEqual([ 'SEND_CHAT' ]);

		emit('roles', 'removed', role());
		expect(room.userRoles).toEqual([]);
		expect(peer.permissions).toEqual([]);
	});

	test('a user role event removes the user role', () => {
		const { room, peer, emit } = setup();
		const userRole = { id: id(3), roomId: id(1), userId: id(7), roleId: id(5), role: role() };

		emit('roomUserRoles', 'created', userRole);
		expect(room.userRoles).toHaveLength(1);
		expect(peer.permissions).toEqual([ 'SEND_CHAT' ]);

		emit('roomUserRoles', 'removed', userRole);
		expect(room.userRoles).toEqual([]);
		expect(peer.permissions).toEqual([]);
	});

	test('a group role reaches a member added to the group, and goes with the membership, the group role and the group', () => {
		const { room, peer, emit } = setup();
		const groupRole = { id: id(4), roomId: id(1), groupId: id(6), roleId: id(5), role: role() };
		const member = { id: id(8), groupId: id(6), userId: id(7) };

		emit('roomGroupRoles', 'created', groupRole);
		emit('groupUsers', 'created', member);
		expect(peer.permissions).toEqual([ 'SEND_CHAT' ]);

		emit('groupUsers', 'removed', member);
		expect(peer.groupIds).toEqual([]);
		expect(peer.permissions).toEqual([]);

		emit('groupUsers', 'created', member);
		emit('roomGroupRoles', 'removed', groupRole);
		expect(room.groupRoles).toEqual([]);
		expect(peer.permissions).toEqual([]);

		emit('roomGroupRoles', 'created', groupRole);
		expect(peer.permissions).toEqual([ 'SEND_CHAT' ]);
		emit('groups', 'removed', { id: id(6), name: 'g', description: '' });
		expect(room.groupRoles).toEqual([]);
		expect(peer.groupIds).toEqual([]);
		expect(peer.permissions).toEqual([]);
	});

	test('a deleted user loses owner and user role rows in the live room', () => {
		const { room, emit } = setup();

		emit('roomOwners', 'created', { id: id(2), roomId: id(1), userId: id(7) });
		emit('roomUserRoles', 'created', { id: id(3), roomId: id(1), userId: id(7), roleId: id(5), role: role() });
		expect(room.owners).toHaveLength(1);
		expect(room.userRoles).toHaveLength(1);

		emit('users', 'removed', { id: id(7), tenantId: id(1), email: 'u@example.edu' });

		expect(room.owners).toEqual([]);
		expect(room.userRoles).toEqual([]);
	});

	test('the accounts of signed-in people are read in pages and keyed by a string id', async () => {
		const { managementService } = setup();
		const userIds = Array.from({ length: 60 }, (_, i) => String(i + 1));

		mockServices.users.find.mockClear();
		mockServices.users.find.mockImplementation(async ({ query }) => ({
			data: query.id.$in.map((userId: number) => ({ id: id(userId), name: `Account ${userId}`, tenantId: id(1), tenantAdmin: userId === 2, tenantOwner: false }))
		}));

		const accounts = await managementService.getAccounts([ ...userIds, 'x', '1' ]);

		expect(mockServices.users.find.mock.calls.map(([ { query } ]) => query.id.$in.length)).toEqual([ 50, 10 ]);
		expect([ ...accounts.keys() ]).toEqual(userIds);
		expect(accounts.get('1')).toEqual({ name: 'Account 1', admin: false });
		expect(accounts.get('2')).toEqual({ name: 'Account 2', admin: true });
	});

	test('a patched room is updated and gets its own default role, a room of another tenant is not', () => {
		const { room, peer, emit } = setup();
		const patched = { id: id(1), name: 'room', tenantId: id(1), locked: true, maxActiveVideos: 4, defaultRoleId: id(5), defaultRole: role() };

		emit('rooms', 'patched', { ...patched, tenantId: id(2), maxActiveVideos: 9 });
		expect(room.maxActiveVideos).toBeUndefined();

		emit('rooms', 'patched', patched);
		expect(room.locked).toBe(true);
		expect(room.maxActiveVideos).toBe(4);
		expect(room.defaultRole).toMatchObject({ id: '5' });
		expect(peer.permissions).toEqual([ 'SEND_CHAT' ]);
	});

	test('a deleted room closes the live room, a new room only closes a live room of another id', () => {
		const first = setup();

		first.emit('rooms', 'created', { id: id(1), name: 'room', tenantId: id(1) });
		expect(first.room.close).not.toHaveBeenCalled();

		first.emit('rooms', 'removed', { id: id(1), name: 'room', tenantId: id(1) });
		expect(first.room.close).toHaveBeenCalled();

		const second = setup();

		second.emit('rooms', 'created', { id: id(2), name: 'room', tenantId: id(1) });
		expect(second.room.close).toHaveBeenCalled();
	});

	test('the tenant\'s default role reaches rooms that use it, of that tenant only', () => {
		const { room, peer, emit } = setup();

		room.defaultRoleFromTenant = true;

		emit('defaults', 'patched', { id: id(1), tenantId: id(2), defaultRoleId: id(5), defaultRole: role() });
		expect(peer.permissions).toEqual([]);

		emit('defaults', 'patched', { id: id(1), tenantId: id(1), defaultRoleId: id(5), defaultRole: role() });
		expect(room.defaultRole).toMatchObject({ id: '5' });
		expect(peer.permissions).toEqual([ 'SEND_CHAT' ]);
	});

	test('getRoom hands out the ids as strings', async () => {
		const { managementService } = setup();

		mockServices.rooms.find.mockResolvedValueOnce({ total: 1,
			data: [ {
				id: id(1),
				name: 'room',
				tenantId: id(1),
				creatorId: id(7),
				defaultRoleId: id(5),
				maxActiveVideos: 12,
				locked: true,
				owners: [ { id: id(2), roomId: id(1), userId: id(7) } ],
				userRoles: [ { id: id(3), roomId: id(1), userId: id(7), roleId: id(5), role: role() } ],
				groupRoles: [ { id: id(4), roomId: id(1), groupId: id(6), roleId: id(5), role: role() } ],
				defaultRole: role()
			} ] });

		const managed = await managementService.getRoom('room', 1);

		expect(managed).toMatchObject({
			id: '1',
			tenantId: '1',
			creatorId: '7',
			defaultRoleId: '5',
			maxActiveVideos: 12,
			owners: [ { id: '2', roomId: '1', userId: '7' } ],
			userRoles: [ { id: '3', roomId: '1', userId: '7', roleId: '5', role: { id: '5', tenantId: '1', permissions: [ { id: '1', name: 'SEND_CHAT' } ] } } ],
			groupRoles: [ { id: '4', roomId: '1', groupId: '6', roleId: '5' } ],
			defaultRole: { id: '5' }
		});
	});
});

// The tenant's default for end-to-end encryption, true/false on PostgreSQL and 1/0 on MySQL/MariaDB,
// reaches an ad-hoc room as a boolean: ServerManager applies it only if it is one.
describe.each([ [ 'PostgreSQL', true, false ], [ 'MySQL/MariaDB', 1, 0 ] ])('an ad-hoc room with the defaults from %s', (_name, on, off) => {
	test.each([
		[ 'on', on, off, true ],
		[ 'off', off, off, false ],
		[ 'empty', null, off, false ],
		[ 'on and locked', on, on, true ],
		[ 'off and locked', off, on, false ]
	])('gets end-to-end encryption %s as a boolean', async (_case, value, lock, expected) => {
		const { managementService } = setup();

		mockServices.defaults.find.mockResolvedValueOnce({ total: 1, data: [ { id: 1, tenantId: 1, endToEndEncryption: value, endToEndEncryptionLock: lock } ] });

		const managed = await managementService.getRoom('ad-hoc', 1);

		expect(managed?.endToEndEncryption).toBe(expected);
	});
});

// A managed room's flags and settings, true/false on PostgreSQL and 1/0 on MySQL/MariaDB, reach
// the room and the client as booleans: the client shows features with `flag && ...`.
describe.each([ [ 'PostgreSQL', true, false ], [ 'MySQL/MariaDB', 1, 0 ] ])('a managed room from %s', (_name, on, off) => {
	const flags = () => ({
		locked: on,
		breakoutsEnabled: off,
		chatEnabled: off,
		raiseHandEnabled: on,
		reactionsEnabled: off,
		filesharingEnabled: off,
		localRecordingEnabled: on,
		meetingsOnly: off,
		simulcast: on,
		echoCancellation: off
	});
	const expected = {
		locked: true,
		breakoutsEnabled: false,
		chatEnabled: false,
		raiseHandEnabled: true,
		reactionsEnabled: false,
		filesharingEnabled: false,
		localRecordingEnabled: true,
		meetingsOnly: false,
		simulcast: true,
		echoCancellation: false
	};

	test('gets its flags and settings from getRoom as booleans, and an unset setting stays unset', async () => {
		const { managementService } = setup();

		mockServices.rooms.find.mockResolvedValueOnce({ total: 1, data: [ { id: 1, name: 'room', tenantId: 1, ...flags(), noiseSuppression: null } ] });

		const managed = await managementService.getRoom('room', 1);

		for (const [ key, value ] of Object.entries(expected))
			expect([ key, managed?.[key as keyof typeof managed] ]).toEqual([ key, value ]);
		expect(managed?.noiseSuppression).toBeNull();
	});

	test('a patched room gives the live room its flags and settings as booleans', () => {
		const { room, emit } = setup();

		emit('rooms', 'patched', { id: 1, name: 'room', tenantId: 1, maxActiveVideos: 4, ...flags() });

		const { simulcast, echoCancellation, ...roomFlags } = expected;

		for (const [ key, value ] of Object.entries(roomFlags))
			expect([ key, room[key] ]).toEqual([ key, value ]);
		expect(room.settings).toMatchObject({ simulcast, echoCancellation });
	});

	test.each([
		[ 'its own on', on, null, off, true ],
		[ 'its own off over the tenant default on', off, on, off, false ],
		[ 'unset, with the tenant default on', null, on, off, true ],
		[ 'unset, with the tenant default off', null, off, off, false ],
		[ 'unset, with no tenant default', null, null, off, false ],
		[ 'its own on, with the tenant default off and locked', on, off, on, false ],
		[ 'its own off, with the tenant default on and locked', off, on, on, true ]
	])('gets end-to-end encryption as a boolean: %s', async (_case, own, tenant, lock, result) => {
		const { managementService } = setup();

		mockServices.rooms.find.mockResolvedValueOnce({ total: 1, data: [ { id: 1, name: 'room', tenantId: 1, endToEndEncryption: own } ] });
		mockServices.defaults.find.mockResolvedValueOnce({ total: 1, data: [ { id: 1, tenantId: 1, endToEndEncryption: tenant, endToEndEncryptionLock: lock } ] });

		const managed = await managementService.getRoom('room', 1);

		expect(managed?.endToEndEncryption).toBe(result);
	});
});

describe('bot services keep their number ids', () => {
	// ServerManager hands the verdict's credentialId to BotJobs, which compares it with the
	// providers' credentialId as a number.
	test('credentialId of a bot verdict stays a number', async () => {
		const { managementService } = setup();

		mockServices['bot-verify'].create.mockResolvedValueOnce({ allowed: true, verified: true, label: 'Recorder', credentialId: 5 });

		const verdict = await managementService.verifyBot({ tenantId: 1, botToken: 'token', address: '192.0.2.1' });

		expect(verdict).toMatchObject({ allowed: true, credentialId: 5 });
	});
});
