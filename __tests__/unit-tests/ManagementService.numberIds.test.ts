import 'jest';
import type Room from '../../src/Room';

// The test plays the management server: a fake socket and feathers client stand in for it.
jest.mock('socket.io-client', () => {
	const { EventEmitter } = jest.requireActual('events');
	const socket = Object.assign(new EventEmitter(), { io: new EventEmitter(), connect: jest.fn(), disconnect: jest.fn() });

	return { __esModule: true, default: () => socket, mockSocket: socket };
});

jest.mock('@feathersjs/feathers', () => {
	const services = new Map();
	const service = (name: string) => {
		if (!services.has(name)) {
			// eslint-disable-next-line no-unused-vars
			const handlers: Record<string, (data: unknown) => void> = {};
			const s: Record<string, unknown> = { find: jest.fn(async () => ({ total: 0, data: [] })), create: jest.fn(), handlers };

			// eslint-disable-next-line no-unused-vars
			s.on = jest.fn((event: string, handler: (data: unknown) => void) => {
				handlers[event] = handler;

				return s;
			});
			services.set(name, s);
		}

		return services.get(name);
	};
	const client: Record<string, unknown> = {
		service,
		reAuthenticate: jest.fn(async () => ({ authentication: { payload: {} } })),
		authenticate: jest.fn(),
		logout: jest.fn(async () => undefined)
	};

	client.configure = () => client;

	return { feathers: () => client, mockServices: services };
});

jest.mock('@feathersjs/socketio-client', () => ({ __esModule: true, default: () => () => undefined }));
jest.mock('@feathersjs/authentication-client', () => ({ __esModule: true, default: () => () => undefined }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ManagementService = require('../../src/ManagementService').default;
const { mockSocket } = jest.requireMock('socket.io-client');
const { mockServices } = jest.requireMock('@feathersjs/feathers');

const flush = async () => {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

// A managed room as the room server keeps it: by its id as text.
const managedRoom = () => ({
	managedId: '5',
	owners: [] as unknown[],
	userRoles: [] as unknown[],
	groupRoles: [] as unknown[],
	permissionsRevision: 0,
	getPeersByManagedId: jest.fn(() => []),
	getPeersByGroupId: jest.fn(() => []),
});

const start = async (room: ReturnType<typeof managedRoom>) => {
	const service = new ManagementService({ managedRooms: new Map([ [ '5', room as unknown as Room ] ]), rooms: new Map(), managedPeers: new Map(), mediaService: {} });

	mockSocket.emit('connect');
	await flush();

	return service;
};

const emit = (name: string, event: string, data: unknown) => mockServices.get(name).handlers[event](data);

afterEach(() => {
	mockSocket.removeAllListeners();
	mockSocket.io.removeAllListeners();
	jest.clearAllMocks();
});

// The management server sends the room id as text on PostgreSQL and as a number on MySQL/MariaDB.
describe.each([ [ 'text', '5' ], [ 'a number', 5 ] ])('events for a room whose id comes as %s', (_kind, roomId) => {
	test('an owner, a user role and a group role reach the live room, and their removal too', async () => {
		const room = managedRoom();
		const service = await start(room);
		const role = { id: roomId === 5 ? 3 : '3', permissions: [] };

		emit('roomOwners', 'created', { id: 1, roomId, userId: roomId === 5 ? 7 : '7' });
		emit('roomUserRoles', 'created', { id: 2, roomId, userId: roomId === 5 ? 8 : '8', roleId: role.id, role });
		emit('roomGroupRoles', 'created', { id: 4, roomId, groupId: roomId === 5 ? 9 : '9', roleId: role.id, role });
		expect([ room.owners.length, room.userRoles.length, room.groupRoles.length ]).toEqual([ 1, 1, 1 ]);
		expect(room.getPeersByManagedId).toHaveBeenCalledWith('7');
		expect(room.getPeersByGroupId).toHaveBeenCalledWith('9');

		emit('roomOwners', 'removed', { id: 1, roomId, userId: roomId === 5 ? 7 : '7' });
		emit('roomUserRoles', 'removed', { id: 2, roomId, userId: roomId === 5 ? 8 : '8', roleId: role.id });
		emit('roomGroupRoles', 'removed', { id: 4, roomId, groupId: roomId === 5 ? 9 : '9', roleId: role.id });
		expect([ room.owners.length, room.userRoles.length, room.groupRoles.length ]).toEqual([ 0, 0, 0 ]);
		service.close();
	});
});
