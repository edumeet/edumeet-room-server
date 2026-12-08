import 'jest';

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

const services: ManagementService[] = [];

const makeService = (): ManagementService => {
	const managementService = new ManagementService({
		managedRooms: new Map(),
		rooms: new Map(),
		managedPeers: new Map(),
		mediaService: {} as unknown as MediaService
	});

	managementService.resolveReady();
	services.push(managementService);

	return managementService;
};

afterEach(() => {
	for (const service of services.splice(0)) if (!service.closed) service.close();
	jest.useRealTimers();
	mockServices.groupUsers?.find.mockReset();
});

describe('ManagementService.getUserGroupIds()', () => {
	it('reads every page of the memberships, as strings', async () => {
		const managementService = makeService();
		const rows = Array.from({ length: 53 }, (_, i) => ({ id: i + 1, groupId: 100 + i, userId: 6 }));

		mockServices.groupUsers.find.mockImplementation(async ({ query }: { query: { $skip: number, $limit: number } }) => ({
			total: rows.length,
			data: rows.slice(query.$skip, query.$skip + query.$limit)
		}));

		const groupIds = await managementService.getUserGroupIds('6');

		expect(groupIds).toHaveLength(53);
		expect(groupIds[0]).toBe('100');
		expect(mockServices.groupUsers.find).toHaveBeenNthCalledWith(1, { query: { userId: 6, $sort: { id: 1 }, $limit: 50, $skip: 0 } });
		expect(mockServices.groupUsers.find).toHaveBeenNthCalledWith(2, { query: { userId: 6, $sort: { id: 1 }, $limit: 50, $skip: 50 } });
	});

	it('asks once when the first page holds them all', async () => {
		const managementService = makeService();
		const rows = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, groupId: i + 1, userId: 6 }));

		mockServices.groupUsers.find.mockResolvedValue({ total: 50, data: rows });

		expect(await managementService.getUserGroupIds('6')).toHaveLength(50);
		expect(mockServices.groupUsers.find).toHaveBeenCalledTimes(1);
	});

	it('takes a list without pages as it is', async () => {
		const managementService = makeService();

		mockServices.groupUsers.find.mockResolvedValue([ { id: 1, groupId: 4, userId: 6 } ]);

		expect(await managementService.getUserGroupIds('6')).toEqual([ '4' ]);
		expect(mockServices.groupUsers.find).toHaveBeenCalledTimes(1);
	});

	it('stops at the total even when the server ignores the offset', async () => {
		const managementService = makeService();
		const rows = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, groupId: i + 1, userId: 6 }));

		mockServices.groupUsers.find.mockResolvedValue({ total: 120, data: rows });

		await managementService.getUserGroupIds('6');

		expect(mockServices.groupUsers.find).toHaveBeenCalledTimes(3);
	});

	it('pages by what the server hands out', async () => {
		const managementService = makeService();
		const rows = Array.from({ length: 45 }, (_, i) => ({ id: i + 1, groupId: i + 1, userId: 6 }));

		mockServices.groupUsers.find.mockImplementation(async ({ query }: { query: { $skip: number } }) => ({
			total: rows.length,
			data: rows.slice(query.$skip, query.$skip + 20)
		}));

		expect(await managementService.getUserGroupIds('6')).toHaveLength(45);
		expect(mockServices.groupUsers.find.mock.calls.map(([ { query } ]) => query.$skip)).toEqual([ 0, 20, 40 ]);
	});

	it('shares one read between everyone who asks for the same user meanwhile', async () => {
		const managementService = makeService();
		// eslint-disable-next-line no-unused-vars
		let answer: (value: unknown) => void = () => undefined;

		mockServices.groupUsers.find.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));

		const first = managementService.getUserGroupIds('6');
		const second = managementService.getUserGroupIds('6');

		await new Promise((resolve) => setImmediate(resolve));
		answer({ total: 1, data: [ { id: 1, groupId: 4, userId: 6 } ] });

		expect(await first).toEqual([ '4' ]);
		expect(await second).toEqual([ '4' ]);
		expect(mockServices.groupUsers.find).toHaveBeenCalledTimes(1);

		mockServices.groupUsers.find.mockResolvedValue({ total: 0, data: [] });
		await managementService.getUserGroupIds('6');

		expect(mockServices.groupUsers.find).toHaveBeenCalledTimes(2);
	});

	it('asks nothing for an id that is not a number', async () => {
		const managementService = makeService();

		expect(await managementService.getUserGroupIds('abc')).toEqual([]);
		expect(mockServices.groupUsers.find).not.toHaveBeenCalled();
	});

	it('gives up when the management server does not answer', async () => {
		jest.useFakeTimers();
		const managementService = makeService();

		mockServices.groupUsers.find.mockImplementation(() => new Promise(() => undefined));

		const reading = expect(managementService.getUserGroupIds('6')).rejects.toThrow('Promise timed out');

		await jest.advanceTimersByTimeAsync(5_000);
		await reading;
	});
});
