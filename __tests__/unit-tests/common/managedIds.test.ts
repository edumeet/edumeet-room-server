import { stringIds, withStringIds } from '../../../src/common/managedIds';

const mysqlRoom = {
	id: 1,
	name: 'room',
	tenantId: 1,
	creatorId: 7,
	defaultRoleId: null,
	ssoId: 'abc',
	createdAt: 1796250082973,
	maxActiveVideos: 12,
	locked: 1,
	owners: [ { id: 2, roomId: 1, userId: 7 } ],
	userRoles: [ { id: 3, roomId: 1, userId: 7, roleId: 5, role: { id: 5, tenantId: 1, permissions: [ { id: 1, name: 'SEND_CHAT' } ] } } ]
};

const postgresRoom = {
	id: '1',
	name: 'room',
	tenantId: '1',
	creatorId: '7',
	defaultRoleId: null,
	ssoId: 'abc',
	createdAt: 1796250082973,
	maxActiveVideos: 12,
	locked: 1,
	owners: [ { id: '2', roomId: '1', userId: '7' } ],
	userRoles: [ { id: '3', roomId: '1', userId: '7', roleId: '5', role: { id: '5', tenantId: '1', permissions: [ { id: '1', name: 'SEND_CHAT' } ] } } ]
};

describe('stringIds()', () => {
	test('turns the number ids of MySQL into the strings of PostgreSQL, at every depth', () => {
		expect(stringIds(mysqlRoom)).toEqual(postgresRoom);
	});

	test('leaves PostgreSQL data as it is', () => {
		expect(stringIds(postgresRoom)).toEqual(postgresRoom);
	});

	test('leaves numbers that are no ids, null and booleans alone', () => {
		expect(stringIds({ createdAt: 5, maxActiveVideos: 12, numberLimit: 3, defaultRoleId: null, locked: true, valid: 0 }))
			.toEqual({ createdAt: 5, maxActiveVideos: 12, numberLimit: 3, defaultRoleId: null, locked: true, valid: 0 });
	});

	test('works on pages and lists and does not change its input', () => {
		const page = { total: 1, limit: 10, skip: 0, data: [ { id: 1 } ] };

		expect(stringIds(page)).toEqual({ total: 1, limit: 10, skip: 0, data: [ { id: '1' } ] });
		expect(page.data[0].id).toBe(1);
		expect(stringIds([ { userId: 7 } ])).toEqual([ { userId: '7' } ]);
		expect(stringIds(undefined)).toBeUndefined();
	});
});

describe('withStringIds()', () => {
	const fakeService = () => {
		// eslint-disable-next-line no-unused-vars, @typescript-eslint/no-explicit-any
		const listeners: Record<string, (...args: any[]) => void> = {};

		return {
			listeners,
			service: {
				find: jest.fn(async () => ({ total: 1, data: [ { id: 1, roomId: 2 } ] })) as jest.Mock,
				get: jest.fn(async () => ({ id: 1, userId: 3 })) as jest.Mock,
				// eslint-disable-next-line no-unused-vars, @typescript-eslint/no-explicit-any
				on: jest.fn(function(this: any, event: string, listener: (...args: any[]) => void): any {
					listeners[event] = listener;

					return this;
				}),
				create: jest.fn(async () => ({ id: 9 })) as jest.Mock
			}
		};
	};

	test('find and get return string ids and pass their arguments on', async () => {
		const { service } = fakeService();
		const wrapped = withStringIds(service);

		expect(await wrapped.find({ query: { name: 'room' } })).toEqual({ total: 1, data: [ { id: '1', roomId: '2' } ] });
		expect(service.find).toHaveBeenCalledWith({ query: { name: 'room' } });
		expect(await wrapped.get(1)).toEqual({ id: '1', userId: '3' });
	});

	test('every listener gets string ids, and on can be chained', () => {
		const { service, listeners } = fakeService();
		const created = jest.fn();
		const removed = jest.fn();

		withStringIds(service).on('created', created)
			.on('removed', removed);

		listeners.created({ id: 1, roomId: 2, userId: 3 });
		listeners.removed({ id: 1, roomId: 2, userId: 3 });

		expect(created).toHaveBeenCalledWith({ id: '1', roomId: '2', userId: '3' });
		expect(removed).toHaveBeenCalledWith({ id: '1', roomId: '2', userId: '3' });
	});

	test('other methods are the service\'s own', async () => {
		const { service } = fakeService();

		expect(await withStringIds(service).create({})).toEqual({ id: 9 });
	});
});
