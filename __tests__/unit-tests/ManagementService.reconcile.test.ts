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
			const s: Record<string, unknown> = { find: jest.fn(), create: jest.fn() };

			s.on = jest.fn(() => s);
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

const TENANT = 7;

interface FakeRoom { id: string; tenantId: number; managedId?: string; initialized: boolean; closed: boolean; notifyPeers: jest.Mock; close: jest.Mock }

const liveRoom = (id: string, managedId?: string, initialized = true): FakeRoom => {
	const room: FakeRoom = { id, tenantId: TENANT, managedId, initialized, closed: false, notifyPeers: jest.fn(), close: jest.fn() };

	room.close.mockImplementation(() => { room.closed = true; });

	return room;
};

// The rooms the management server knows now, by name. ids as Postgres (string) or MySQL (number) return them.
const answer = (known: Record<string, number | string>) => async ({ query }: { query: { name: string; tenantId: number } }) => {
	const id = query.tenantId === TENANT ? known[query.name] : undefined;

	return id === undefined ? { total: 0, data: [] } : { total: 1, data: [ { id, name: query.name, tenantId: TENANT } ] };
};

const flush = async () => {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

// Reconnect: the socket connects again and the room server compares its live rooms.
const reconnectWith = async (rooms: FakeRoom[], find: jest.Mock) => {
	const roomsMap = new Map(rooms.map((r) => [ `${r.tenantId}/${r.id}`, r as unknown as Room ]));
	const service = new ManagementService({ managedRooms: new Map(), rooms: roomsMap, managedPeers: new Map(), mediaService: {} });

	mockServices.get('rooms').find = find;
	mockSocket.emit('connect');
	await flush();

	return service;
};

// Every test makes its own ManagementService on the same fake socket.
afterEach(() => {
	mockSocket.removeAllListeners();
	mockSocket.io.removeAllListeners();
	jest.clearAllMocks();
});

describe('reconcileRooms() after a reconnect to the management server', () => {
	test('leaves a managed room open whose id the management server still has (id as number)', async () => {
		const math = liveRoom('math', '5');
		const find = jest.fn(answer({ math: 5 }));

		const service = await reconnectWith([ math ], find);

		expect(find).toHaveBeenCalledWith({ query: { name: 'math', tenantId: TENANT } });
		expect(math.close).not.toHaveBeenCalled();
		service.close();
	});

	test('leaves a managed room open whose id the management server still has (id as string, Postgres bigint)', async () => {
		const math = liveRoom('math', '5');

		const service = await reconnectWith([ math ], jest.fn(answer({ math: '5' })));

		expect(math.close).not.toHaveBeenCalled();
		service.close();
	});

	test('leaves an unmanaged room open that still has no managed room', async () => {
		const adhoc = liveRoom('adhoc');

		const service = await reconnectWith([ adhoc ], jest.fn(answer({})));

		expect(adhoc.close).not.toHaveBeenCalled();
		service.close();
	});

	test('closes an unmanaged room whose name a managed room took meanwhile', async () => {
		const squat = liveRoom('course101');

		const service = await reconnectWith([ squat ], jest.fn(answer({ course101: 9 })));

		expect(squat.notifyPeers).toHaveBeenCalledWith('escapeMeeting', {});
		expect(squat.close).toHaveBeenCalled();
		service.close();
	});

	test('closes a managed room that was deleted meanwhile, or replaced by another room of its name', async () => {
		const gone = liveRoom('gone', '6');
		const replaced = liveRoom('replaced', '8');

		const service = await reconnectWith([ gone, replaced ], jest.fn(answer({ replaced: 11 })));

		expect(gone.close).toHaveBeenCalled();
		expect(replaced.close).toHaveBeenCalled();
		service.close();
	});

	test('closes nothing when the management server does not answer', async () => {
		const math = liveRoom('math', '5');
		const adhoc = liveRoom('adhoc');

		const service = await reconnectWith([ math, adhoc ], jest.fn(async () => { throw new Error('timeout'); }));

		expect(math.close).not.toHaveBeenCalled();
		expect(adhoc.close).not.toHaveBeenCalled();
		service.close();
	});

	test('skips a room that is still being set up', async () => {
		const opening = liveRoom('opening', undefined, false);
		const find = jest.fn(answer({ opening: 3 }));

		const service = await reconnectWith([ opening ], find);

		expect(find).not.toHaveBeenCalled();
		expect(opening.close).not.toHaveBeenCalled();
		service.close();
	});

	test('a mix: only the rooms that changed are closed', async () => {
		const rooms = [ liveRoom('math', '5'), liveRoom('adhoc'), liveRoom('course101'), liveRoom('gone', '6') ];

		const service = await reconnectWith(rooms, jest.fn(answer({ math: '5', course101: 9 })));

		expect(rooms.map((r) => r.closed)).toEqual([ false, false, true, true ]);
		service.close();
	});
});
