import 'jest';
import { Socket } from 'socket.io';
import { socketHandler } from '../../src/common/socketHandler';
import ServerManager from '../../src/ServerManager';

describe('Server', () => {
	beforeAll(() => {
		// socketHandler hands valid connections off to the global serverManager.
		global.serverManager = {
			handleConnection: jest.fn().mockResolvedValue(undefined),
		} as unknown as ServerManager;
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it('Passes the bot token from the handshake body and the bot type from the query', () => {
		const socket = {
			id: 'socketId',
			handshake: {
				query: { roomId: 'r', peerId: 'p', reconnectKey: 'k', headless: '1', botType: 'recorder' },
				auth: { botToken: 'secret' },
				headers: { host: 'tenant.example.com' },
			},
			on: jest.fn(),
			once: jest.fn(),
			removeAllListeners: jest.fn(),
			disconnect: jest.fn(),
		} as unknown as Socket;

		socketHandler(socket);

		const args = (global.serverManager.handleConnection as jest.Mock).mock.calls.at(-1);

		expect(args.slice(8)).toEqual([ true, 'secret', 'recorder' ]);
	});

	it('Passes a bot id from the query only when it is a uuid, and not the job id of the old contract', () => {
		const botId = '5B2F1C1E-0000-4000-8000-000000000000';
		const connect = (query: Record<string, string>) => {
			socketHandler({
				id: 'socketId',
				handshake: {
					query: { roomId: 'r', peerId: 'p', reconnectKey: 'k', headless: '1', ...query },
					auth: { botToken: 'secret' },
					headers: { host: 'tenant.example.com' },
				},
				on: jest.fn(),
				once: jest.fn(),
				removeAllListeners: jest.fn(),
				disconnect: jest.fn(),
			} as unknown as Socket);

			return (global.serverManager.handleConnection as jest.Mock).mock.calls.at(-1)[12];
		};

		expect(connect({ botId })).toBe(botId.toLowerCase());
		expect(connect({ botId: '../etc' })).toBeUndefined();
		expect(connect({ jobId: botId })).toBeUndefined();
	});

	describe('sign-in token, meeting token and reconnect key', () => {
		// What handleConnection got as reconnectKey, token and meetingToken, or undefined when the
		// socket was refused.
		const connect = (query: Record<string, unknown>, auth?: Record<string, unknown>) => {
			const handleConnection = global.serverManager.handleConnection as jest.Mock;
			const before = handleConnection.mock.calls.length;
			const socket = {
				id: 'socketId',
				handshake: { query: { roomId: 'r', peerId: 'p', ...query }, auth, headers: { host: 'tenant.example.com' } },
				on: jest.fn(),
				once: jest.fn(),
				removeAllListeners: jest.fn(),
				disconnect: jest.fn(),
			} as unknown as Socket;

			socketHandler(socket);

			if (handleConnection.mock.calls.length === before) return undefined;

			const args = handleConnection.mock.calls.at(-1);

			return { reconnectKey: args[4], token: args[6], meetingToken: args[7] };
		};

		it('are read from the handshake body', () => {
			expect(connect({}, { reconnectKey: 'k', token: 'jwt', meetingToken: 'abcdefghjklm' }))
				.toEqual({ reconnectKey: 'k', token: 'jwt', meetingToken: 'ABCDEFGHJKLM' });
			expect(connect({}, { reconnectKey: 'k' })).toEqual({ reconnectKey: 'k', token: undefined, meetingToken: undefined });
		});

		it('are still read from the query, which a client from before sends', () => {
			expect(connect({ reconnectKey: 'k', token: 'jwt', meetingToken: 'abcdefghjklm' }))
				.toEqual({ reconnectKey: 'k', token: 'jwt', meetingToken: 'ABCDEFGHJKLM' });
			expect(connect({ reconnectKey: 'k', token: 'jwt' }, {})).toEqual({ reconnectKey: 'k', token: 'jwt', meetingToken: undefined });
			expect(connect({ reconnectKey: 'k', token: 'jwt' }, { botToken: 'secret' })).toMatchObject({ reconnectKey: 'k', token: 'jwt' });
		});

		it('are taken from the body when both are there', () => {
			expect(connect({ reconnectKey: 'old', token: 'old', meetingToken: 'oldoldoldold' }, { reconnectKey: 'k', token: 'jwt', meetingToken: 'abcdefghjklm' }))
				.toEqual({ reconnectKey: 'k', token: 'jwt', meetingToken: 'ABCDEFGHJKLM' });
			// each on its own: a value the body does not have comes from the query
			expect(connect({ reconnectKey: 'k', token: 'old' }, { token: 'jwt' })).toMatchObject({ reconnectKey: 'k', token: 'jwt' });
		});

		it('count only as text', () => {
			expect(connect({ reconnectKey: 'k' }, { token: { a: 1 }, meetingToken: 7 })).toEqual({ reconnectKey: 'k', token: undefined, meetingToken: undefined });
			expect(connect({ reconnectKey: 'k', token: [ 'a', 'b' ] })).toEqual({ reconnectKey: 'k', token: undefined, meetingToken: undefined });
			expect(connect({ reconnectKey: 'k' }, { reconnectKey: [ 'x' ], token: '' })).toEqual({ reconnectKey: 'k', token: undefined, meetingToken: undefined });
		});

		it('refuse the socket without a reconnect key in either place', () => {
			expect(connect({}, { token: 'jwt' })).toBeUndefined();
			expect(connect({ reconnectKey: [ 'a', 'b' ] })).toBeUndefined();
			expect(connect({}, { reconnectKey: { a: 1 } })).toBeUndefined();
		});
	});

	it('Handles query parameters', () => {
		const socket = {
			id: 'socketId',
			handshake: {
				query: {
					roomId: 'roomId',
					peerId: 'peerId',
					reconnectKey: 'reconnectKey',
				},
				headers: {
					host: 'tenant.example.com',
				},
			},
			on: jest.fn(),
			once: jest.fn(),
			removeAllListeners: jest.fn(),
			disconnect: jest.fn(),
		} as unknown as Socket;

		socketHandler(socket);

		expect(socket.disconnect).not.toHaveBeenCalled();
	});

	it('Handles missing query parameters', () => {
		const socket = {
			id: 'socketId',
			handshake: {
				query: {},
			},
			on: jest.fn(),
			once: jest.fn(),
			removeAllListeners: jest.fn(),
			disconnect: jest.fn(),
		} as unknown as Socket;

		socketHandler(socket);

		expect(socket.disconnect).toHaveBeenCalled();
	});

	it('Handles missing roomId', () => {
		const socket = {
			id: 'socketId',
			handshake: {
				query: {
					peerId: 'peerId',
				},
			},
			on: jest.fn(),
			once: jest.fn(),
			removeAllListeners: jest.fn(),
			disconnect: jest.fn(),
		} as unknown as Socket;

		socketHandler(socket);

		expect(socket.disconnect).toHaveBeenCalled();
	});

	it('Handles missing peerId', () => {
		const socket = {
			id: 'socketId',
			handshake: {
				query: {
					roomId: 'roomId',
				},
			},
			on: jest.fn(),
			once: jest.fn(),
			removeAllListeners: jest.fn(),
			disconnect: jest.fn(),
		} as unknown as Socket;

		socketHandler(socket);

		expect(socket.disconnect).toHaveBeenCalled();
	});
});