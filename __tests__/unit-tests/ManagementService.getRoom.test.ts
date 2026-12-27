import 'jest';
import { BaseConnection } from 'edumeet-common';

// The real ManagementService with a management server that answers from these tables.
type FakeService = { find: jest.Mock; get: jest.Mock; create: jest.Mock; on: jest.Mock };

const mockServices: Record<string, FakeService> = {};
const mockSocket = { connected: true, on: jest.fn(), io: { on: jest.fn() }, connect: jest.fn(), disconnect: jest.fn() };

jest.mock('socket.io-client', () => ({
	__esModule: true,
	default: () => mockSocket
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
import ServerManager from '../../src/ServerManager';
import MediaService from '../../src/MediaService';
import Room from '../../src/Room';
import { Peer } from '../../src/Peer';
import { getConfig } from '../../src/Config';

const TENANT = 7;
// Role ids as getRoom hands them out: strings, whatever the management server's database.
const participant = { id: '3', name: 'participant', permissions: [ { id: '1', name: 'SEND_CHAT' } ] };
const presenter = { id: '4', name: 'presenter', permissions: [ { id: '2', name: 'SHARE_SCREEN' } ] };

const closeAfter: Array<{ closed: boolean; close: () => void }> = [];

// rooms: the managed rooms of the tenant by name. defaults: the tenant's defaults row, if any.
const setup = (rooms: Record<string, object>, defaults?: object) => {
	const liveRooms = new Map<string, Room>();
	const peers = new Map<string, Peer>();
	const managementService = new ManagementService({
		managedRooms: new Map(),
		rooms: liveRooms,
		managedPeers: new Map(),
		mediaService: {} as unknown as MediaService
	});

	managementService.resolveReady();
	closeAfter.push(managementService);

	mockServices.tenantFQDNs.find.mockResolvedValue({ total: 1, data: [ { tenantId: TENANT } ] });
	mockServices.rooms.find.mockImplementation(async ({ query }: { query: { name: string } }) => {
		const room = rooms[query.name];

		return room ? { total: 1, data: [ { name: query.name, tenantId: TENANT, owners: [], groupRoles: [], userRoles: [], ...room } ] } : { total: 0, data: [] };
	});
	mockServices.defaults.find.mockResolvedValue(defaults ? { total: 1, data: [ { id: 1, tenantId: TENANT, ...defaults } ] } : { total: 0, data: [] });

	const manager = new ServerManager({
		mediaService: {} as unknown as MediaService,
		peers,
		rooms: liveRooms,
		managedPeers: new Map(),
		managedRooms: new Map(),
		managementService
	});

	// Opens the room as a browser does and says what the participant was told.
	const enter = async (roomId: string): Promise<string[]> => {
		const notify = jest.fn();
		const connection = {
			id: `c-${roomId}`,
			address: { address: '10.0.0.2' },
			notify,
			request: jest.fn(),
			close: jest.fn(),
			on: jest.fn(),
			once: jest.fn(),
			removeAllListeners: jest.fn(),
			pipeline: { use: jest.fn(), remove: jest.fn(), execute: jest.fn() }
		} as unknown as BaseConnection;

		await manager.handleConnection(connection, `peer-${roomId}`, roomId, 'tenant.example.edu', 'key', 'Ada');

		const room = liveRooms.get(`${TENANT}/${roomId}`);
		const peer = peers.get(`peer-${roomId}`);

		if (room) closeAfter.push(room);
		if (peer) closeAfter.push(peer);
		await room?.roomReady;
		// What follows the room's answer runs in the background.
		await new Promise((resolve) => setImmediate(resolve));

		return notify.mock.calls.map(([ notification ]) => notification.method);
	};

	return { managementService, enter, liveRooms };
};

beforeEach(() => {
	// The media side of a join is not part of this.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	jest.spyOn(Room.prototype as any, 'assignRouter').mockResolvedValue(undefined);
});

afterEach(() => {
	for (const item of closeAfter.splice(0)) if (!item.closed) item.close();
	jest.restoreAllMocks();
});

describe('getRoom() and the default role', () => {
	test('a tenant with defaults but no default role gives no role, not an empty list', async () => {
		const { managementService } = setup({ physics: { id: 12 } }, { lockedUnmanaged: false });

		const adHoc = await managementService.getRoom('anything', TENANT);
		const managed = await managementService.getRoom('physics', TENANT);

		expect(adHoc?.defaultRole).toBeUndefined();
		expect(adHoc?.defaultRoleFromTenant).toBe(false);
		expect(managed?.defaultRole).toBeUndefined();
		expect(managed?.defaultRoleFromTenant).toBe(false);
	});

	test('the default role of the tenant applies to ad-hoc rooms and to managed rooms without their own', async () => {
		const { managementService } = setup({ physics: { id: 12 } }, { defaultRoleId: participant.id, defaultRole: participant });

		const adHoc = await managementService.getRoom('anything', TENANT);
		const managed = await managementService.getRoom('physics', TENANT);

		expect(adHoc?.defaultRole).toEqual(participant);
		expect(adHoc?.defaultRoleFromTenant).toBe(true);
		expect(managed?.defaultRole).toEqual(participant);
		expect(managed?.defaultRoleFromTenant).toBe(true);
	});

	test('a managed room keeps its own default role', async () => {
		const { managementService } = setup({ physics: { id: 12, defaultRoleId: presenter.id, defaultRole: presenter } }, { defaultRoleId: participant.id, defaultRole: participant });

		const managed = await managementService.getRoom('physics', TENANT);

		expect(managed?.defaultRole).toEqual(presenter);
		expect(managed?.defaultRoleFromTenant).toBe(false);
	});
});

describe('entering a room of a tenant with defaults but no default role', () => {
	test('an ad-hoc room opens', async () => {
		const { enter } = setup({}, { lockedUnmanaged: false });

		expect(await enter('anything')).toContain('roomReady');
	});

	test('a managed room opens', async () => {
		const { enter } = setup({ physics: { id: 12, locked: false } }, { lockedUnmanaged: false });

		expect(await enter('physics')).toContain('roomReady');
	});

	test('a locked ad-hoc room puts a guest into the lobby', async () => {
		const { enter } = setup({}, { lockedUnmanaged: true });

		expect(await enter('anything')).toContain('enteredLobby');
	});
});

describe('the time limit of ad-hoc rooms', () => {
	const config = getConfig();
	const original = config.defaultRoomSettings;

	const limitOf = async (rooms: Record<string, object>, defaults: object | undefined, roomId: string) => {
		const { enter, liveRooms } = setup(rooms, defaults);

		await enter(roomId);

		return liveRooms.get(`${TENANT}/${roomId}`)?.timeLimitMinutes;
	};

	const serverLimit = (minutes?: number) => {
		config.defaultRoomSettings = { ...original, maxMeetingMinutesUnmanaged: minutes };
	};

	afterEach(() => {
		config.defaultRoomSettings = original;
	});

	test('without a value anywhere there is no limit', async () => {
		serverLimit(undefined);

		expect(await limitOf({}, { lockedUnmanaged: false }, 'anything')).toBeUndefined();
		expect(await limitOf({}, undefined, 'other')).toBeUndefined();
	});

	test('the room-server value applies when the tenant has no defaults or no value', async () => {
		serverLimit(40);

		expect(await limitOf({}, undefined, 'anything')).toBe(40);
		expect(await limitOf({}, { lockedUnmanaged: false, maxMeetingMinutesUnmanaged: null }, 'other')).toBe(40);
	});

	test('the tenant value wins over the room-server value, and tenant 0 is no limit', async () => {
		serverLimit(40);

		expect(await limitOf({}, { lockedUnmanaged: false, maxMeetingMinutesUnmanaged: 15 }, 'anything')).toBe(15);
		expect(await limitOf({}, { lockedUnmanaged: false, maxMeetingMinutesUnmanaged: 0 }, 'other')).toBeUndefined();
	});

	test('a locked ad-hoc room has the limit too', async () => {
		serverLimit(undefined);

		expect(await limitOf({}, { lockedUnmanaged: true, maxMeetingMinutesUnmanaged: 15 }, 'anything')).toBe(15);
	});

	test('a managed room has no limit', async () => {
		serverLimit(40);

		expect(await limitOf({ physics: { id: 12, locked: false } }, { lockedUnmanaged: false, maxMeetingMinutesUnmanaged: 15 }, 'physics')).toBeUndefined();
	});
});

describe('the attendance list of a room', () => {
	const daysOf = async (room: object, defaults?: object) =>
		(await setup({ physics: { id: 12, ...room } }, defaults).managementService.getRoom('physics', TENANT))?.attendanceDays;

	test('is on when the room has it on and the tenant keeps lists', async () => {
		expect(await daysOf({ attendanceEnabled: true }, { attendanceDays: 180 })).toBe(180);
		expect(await daysOf({ attendanceEnabled: 1 }, { attendanceDays: 1 })).toBe(1);
	});

	test('is off when either of the two is off or the management server does not know it', async () => {
		expect(await daysOf({ attendanceEnabled: true }, { attendanceDays: null })).toBeUndefined();
		expect(await daysOf({ attendanceEnabled: true })).toBeUndefined();
		expect(await daysOf({ attendanceEnabled: false }, { attendanceDays: 180 })).toBeUndefined();
		expect(await daysOf({ attendanceEnabled: 0 }, { attendanceDays: 180 })).toBeUndefined();
		expect(await daysOf({}, {})).toBeUndefined();
	});

	test('is for managed rooms only', async () => {
		const { enter, liveRooms } = setup({ physics: { id: 12, locked: false, attendanceEnabled: true } }, { lockedUnmanaged: false, attendanceDays: 180 });

		await enter('physics');
		await enter('anything');

		expect(liveRooms.get(`${TENANT}/physics`)?.attendanceDays).toBe(180);
		expect(liveRooms.get(`${TENANT}/physics`)?.reportAttendance).toBeDefined();
		expect(liveRooms.get(`${TENANT}/anything`)?.attendanceDays).toBeUndefined();
		expect(liveRooms.get(`${TENANT}/anything`)?.reportAttendance).toBeUndefined();
	});

	test('is reported with the id of the room; an older management server without the service keeps none', async () => {
		const { managementService } = setup({});
		const report = { sessionId: 'a', startedAt: 1, people: [] };
		const create = mockServices['attendance-reports'].create;

		create.mockResolvedValueOnce({ kept: true });
		expect(await managementService.reportAttendance('12', report)).toBe(true);
		expect(create).toHaveBeenCalledWith({ roomId: 12, ...report });

		create.mockResolvedValueOnce({ kept: false });
		expect(await managementService.reportAttendance('12', report)).toBe(false);

		create.mockRejectedValueOnce(Object.assign(new Error('no service'), { name: 'NotFound' }));
		expect(await managementService.reportAttendance('12', report)).toBe(false);

		create.mockRejectedValueOnce(new Error('unreachable'));
		await expect(managementService.reportAttendance('12', report)).rejects.toThrow('unreachable');
	});

	test('is not queued while the management server is away, so an old report never arrives after a newer one', async () => {
		const { managementService } = setup({});
		const create = mockServices['attendance-reports'].create;

		create.mockClear();
		mockSocket.connected = false;
		await expect(managementService.reportAttendance('12', { sessionId: 'a', startedAt: 1, people: [] })).rejects.toThrow('not connected');
		mockSocket.connected = true;
		expect(create).not.toHaveBeenCalled();
	});
});
