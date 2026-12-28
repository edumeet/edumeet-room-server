import 'jest';
import ServerManager from '../../src/ServerManager';
import Room from '../../src/Room';
import { Peer } from '../../src/Peer';
import MediaService from '../../src/MediaService';
import ManagementService from '../../src/ManagementService';
import BreakoutRoom from '../../src/BreakoutRoom';
import { MAX_ACTIVE_BOT_JOBS } from '../../src/BotJobs';
import { getConfig } from '../../src/Config';
import { BaseConnection } from 'edumeet-common';
import * as providerClient from '../../src/common/botProviderClient';
import { pendingStops } from '../../src/common/botProviderStop';

jest.mock('../../src/common/botProviderClient', () => ({
	...jest.requireActual('../../src/common/botProviderClient'),
	stopProviderJob: jest.fn(async () => undefined),
	getProviderBotJobs: jest.fn(async () => []),
}));

const getProviderBotJobs = providerClient.getProviderBotJobs as jest.Mock;
const stopProviderJob = providerClient.stopProviderJob as jest.Mock;

type Verdict = { allowed: true; verified: boolean } | { allowed: false; reason: string };

const makeConnection = () => ({
	id: `c-${Math.random()}`,
	address: { address: '10.0.0.2', forwardedFor: '203.0.113.7' },
	notify: jest.fn(),
	request: jest.fn(),
	close: jest.fn(),
	on: jest.fn(),
	once: jest.fn(),
	removeAllListeners: jest.fn(),
	pipeline: { use: jest.fn(), remove: jest.fn(), execute: jest.fn() },
}) as unknown as BaseConnection & { notify: jest.Mock; close: jest.Mock };

const setup = ({ tenantId = 7, verdict }: { tenantId?: number; verdict?: Verdict } = {}) => {
	const verifyBot = jest.fn(async () => verdict ?? { allowed: true, verified: false });
	const managementService = {
		getTenantFromFqdn: jest.fn(async () => tenantId),
		verifyBot,
	} as unknown as ManagementService;
	const rooms = new Map<string, Room>();
	const peers = new Map<string, Peer>();
	const manager = new ServerManager({
		mediaService: {} as unknown as MediaService,
		peers,
		rooms,
		managedPeers: new Map(),
		managedRooms: new Map(),
		managementService,
	});

	const openRoom = (): Room => {
		const room = new Room({ id: 'r', tenantId, mediaService: {} as unknown as MediaService });
		const human = new Peer({ id: 'human', sessionId: room.sessionId, reconnectKey: 'hk' });

		jest.spyOn(human, 'notify').mockImplementation(() => undefined);
		jest.spyOn(room, 'addPeer').mockResolvedValue(undefined);
		room.joinPeer(human);
		room.resolveRoomReady();
		rooms.set(`${tenantId}/r`, room);

		return room;
	};

	const connectBot = (connection = makeConnection(), botToken?: string, botType?: string, botSession?: string) =>
		manager.handleConnection(connection, `bot-${Math.random()}`, 'r', 'tenant.example.edu', 'rk', 'Recorder', undefined, undefined, true, botToken, botType, botSession);

	return { manager, rooms, peers, verifyBot, openRoom, connectBot };
};

afterEach(() => {
	jest.restoreAllMocks();
});

describe('a headless connection', () => {
	test('is refused while the room is not open, and opens no room', async () => {
		const { rooms, peers, connectBot, verifyBot } = setup();
		const connection = makeConnection();

		await connectBot(connection);

		expect(connection.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'roomNotOpen' } });
		expect(connection.close).toHaveBeenCalledTimes(1);
		expect(rooms.size).toBe(0);
		expect(peers.size).toBe(0);
		expect(verifyBot).not.toHaveBeenCalled();
	});

	test('is refused when only bots are left in the room', async () => {
		const { rooms, connectBot } = setup();
		const room = new Room({ id: 'r', tenantId: 7, mediaService: {} as unknown as MediaService });
		const bot = new Peer({ id: 'other-bot', sessionId: room.sessionId, reconnectKey: 'bk', headless: true });

		jest.spyOn(bot, 'notify').mockImplementation(() => undefined);
		room.joinPeer(bot);
		rooms.set('7/r', room);

		const connection = makeConnection();

		await connectBot(connection);

		expect(connection.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'roomNotOpen' } });
	});

	test('asks the management server with the tenant, the token and the client address', async () => {
		const { openRoom, connectBot, verifyBot } = setup({ verdict: { allowed: true, verified: true } });

		openRoom();
		await connectBot(makeConnection(), 'secret');

		expect(verifyBot).toHaveBeenCalledWith({ tenantId: 7, botToken: 'secret', address: '203.0.113.7' });
	});

	test('is refused with the management server\'s reason', async () => {
		const { openRoom, connectBot, peers } = setup({ verdict: { allowed: false, reason: 'botTokenRejected' } });
		const connection = makeConnection();

		openRoom();
		await connectBot(connection, 'wrong');

		expect(connection.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'botTokenRejected' } });
		expect(connection.close).toHaveBeenCalledTimes(1);
		expect(peers.size).toBe(0);
	});

	test('becomes a verified bot with its type when the management server says so', async () => {
		const { openRoom, connectBot, peers } = setup({ verdict: { allowed: true, verified: true } });
		const room = openRoom();

		await connectBot(makeConnection(), 'secret', 'recorder');

		const bot = [ ...peers.values() ][0];

		expect(bot.headless).toBe(true);
		expect(bot.botVerified).toBe(true);
		expect(bot.botType).toBe('recorder');
		expect(room.addPeer).toHaveBeenCalledWith(bot, false);
	});

	test('becomes a generic bot under the all-bots policy and drops an unknown type', async () => {
		const { openRoom, connectBot, peers } = setup({ verdict: { allowed: true, verified: false } });

		openRoom();
		await connectBot(makeConnection(), undefined, 'toaster');

		const bot = [ ...peers.values() ][0];

		expect(bot.headless).toBe(true);
		expect(bot.botVerified).toBe(false);
		expect(bot.botType).toBeUndefined();
	});

	test('skips the management server outside a tenant and joins as a generic bot', async () => {
		const { openRoom, connectBot, peers, verifyBot } = setup({ tenantId: 0 });

		openRoom();
		await connectBot(makeConnection(), 'secret');

		expect(verifyBot).not.toHaveBeenCalled();
		expect([ ...peers.values() ][0].botVerified).toBe(false);
	});
});

describe('a headless connection while the management service gives no answer', () => {
	test('is refused rather than admitted', async () => {
		const { openRoom, connectBot, peers, verifyBot } = setup();
		const connection = makeConnection();

		verifyBot.mockResolvedValueOnce(undefined as never);
		openRoom();
		await connectBot(connection, 'secret');

		expect(connection.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'botsNotAllowed' } });
		expect(peers.size).toBe(0);
	});
});

describe('a headless connection whose room closes while the management server is asked', () => {
	test('is refused instead of being left hanging', async () => {
		const { openRoom, connectBot, peers, verifyBot } = setup();
		const room = openRoom();
		const connection = makeConnection();

		verifyBot.mockImplementationOnce(async () => {
			room.close();

			return { allowed: true, verified: true };
		});

		await connectBot(connection, 'secret');

		expect(connection.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'roomNotOpen' } });
		expect(connection.close).toHaveBeenCalledTimes(1);
		expect(peers.size).toBe(0);
	});
});

describe('a headless connection naming a breakout session', () => {
	test('is refused when no such breakout room exists', async () => {
		const { openRoom, connectBot, peers } = setup({ verdict: { allowed: true, verified: true } });
		const connection = makeConnection();

		openRoom();
		await connectBot(connection, 'secret', 'recorder', 'no-such-session');

		expect(connection.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'sessionNotOpen' } });
		expect(peers.size).toBe(0);
	});

	test('carries the session on the peer when the breakout room exists, even empty', async () => {
		const { openRoom, connectBot, peers } = setup({ verdict: { allowed: true, verified: true } });
		const room = openRoom();
		const breakout = new BreakoutRoom({ parent: room, name: 'b' });

		room.breakoutRooms.set(breakout.sessionId, breakout);
		await connectBot(makeConnection(), 'secret', 'recorder', breakout.sessionId);

		expect([ ...peers.values() ][0].botSessionId).toBe(breakout.sessionId);
	});
});

describe('a bot that comes for its jobs', () => {
	const botId = '5b2f1c1e-0000-4000-8000-000000000000';
	const jobId = '6c3a2d2f-0000-4000-8000-00000000000a';
	const recorder = { credentialId: 7, label: 'Acme Recorder', jobTypes: [ 'recorder' as const ], apiUrl: 'https://rec.example.com', apiSecret: 'key' };
	const verified = { allowed: true as const, verified: true, credentialId: 7, jobTypes: [ 'recorder' ] };

	beforeEach(() => {
		getProviderBotJobs.mockReset();
		getProviderBotJobs.mockImplementation(async () => [ { jobId, type: 'recorder' } ]);
		stopProviderJob.mockClear();
	});

	const connectJobBot = (manager: ServerManager, botType: string | undefined = 'recorder', id = botId) => {
		const connection = makeConnection();

		return manager.handleConnection(connection, `bot-${Math.random()}`, 'r', 'tenant.example.edu', 'rk', 'Recorder', undefined, undefined, true, 'secret', botType, undefined, id)
			.then(() => connection);
	};

	test('is let in with the jobs its provider names when the key is the provider\'s', async () => {
		const { manager, openRoom, peers } = setup({ verdict: verified as Verdict });
		const room = openRoom();

		room.botProviders = [ recorder ];
		await connectJobBot(manager);

		const bot = [ ...peers.values() ].find((p) => p.headless);

		expect(bot?.botId).toBe(botId);
		expect(room.botJobs.active).toEqual([ expect.objectContaining({ id: jobId, state: 'starting' }) ]);
	});

	test('asks its provider by the host it came by, not the one the room was opened on', async () => {
		const { manager, openRoom } = setup({ verdict: verified as Verdict });
		const room = openRoom();

		room.botProviders = [ recorder ];
		room.tenantFqdn = 'other-name.example.edu';
		await connectJobBot(manager);

		expect(getProviderBotJobs).toHaveBeenCalledWith(recorder, botId, { host: 'tenant.example.edu', roomId: 'r' });
	});

	test('waits for the room to be ready, as its providers are known only then', async () => {
		const { manager, rooms, peers } = setup({ verdict: verified as Verdict });
		const room = new Room({ id: 'r', tenantId: 7, mediaService: {} as unknown as MediaService });
		const human = new Peer({ id: 'human', sessionId: room.sessionId, reconnectKey: 'hk' });

		jest.spyOn(human, 'notify').mockImplementation(() => undefined);
		jest.spyOn(room, 'addPeer').mockResolvedValue(undefined);
		room.joinPeer(human);
		rooms.set('7/r', room);

		const arriving = connectJobBot(manager);

		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(getProviderBotJobs).not.toHaveBeenCalled();

		room.botProviders = [ recorder ];
		room.resolveRoomReady();
		await arriving;

		expect([ ...peers.values() ].find((p) => p.headless)?.botId).toBe(botId);
	});

	test('is refused when the room closes before it is ready', async () => {
		const { manager, rooms } = setup({ verdict: verified as Verdict });
		const room = new Room({ id: 'r', tenantId: 7, mediaService: {} as unknown as MediaService });
		const human = new Peer({ id: 'human', sessionId: room.sessionId, reconnectKey: 'hk' });

		jest.spyOn(human, 'notify').mockImplementation(() => undefined);
		room.joinPeer(human);
		rooms.set('7/r', room);

		const arriving = connectJobBot(manager);

		for (let i = 0; i < 20; i++) await Promise.resolve();
		room.close();

		const connection = await arriving;

		expect(connection.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'roomNotOpen' } });
		expect(room.listenerCount('close')).toBe(0);
	});

	test('asks by the host it came by, in lower case and without a trailing dot', async () => {
		const { manager, openRoom } = setup({ verdict: verified as Verdict });

		openRoom().botProviders = [ recorder ];
		await manager.handleConnection(makeConnection(), 'bot-host', 'r', 'Tenant.Example.EDU.', 'rk', 'Recorder', undefined, undefined, true, 'secret', 'recorder', undefined, botId);

		expect(getProviderBotJobs).toHaveBeenCalledWith(recorder, botId, { host: 'tenant.example.edu', roomId: 'r' });
	});

	test('is refused when the room could not be made ready', async () => {
		const { manager, rooms } = setup({ verdict: verified as Verdict });
		const room = new Room({ id: 'r', tenantId: 7, mediaService: {} as unknown as MediaService });
		const human = new Peer({ id: 'human', sessionId: room.sessionId, reconnectKey: 'hk' });

		jest.spyOn(human, 'notify').mockImplementation(() => undefined);
		room.joinPeer(human);
		rooms.set('7/r', room);
		room.rejectRoomReady(new Error('management down'));

		const connection = await connectJobBot(manager);

		expect(connection.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'roomNotOpen' } });
	});

	test('of a breakout room gone after a restart is refused, and its jobs are stopped at the provider', async () => {
		const { manager, openRoom } = setup({ verdict: verified as Verdict });

		openRoom().botProviders = [ recorder ];

		const connection = makeConnection();

		await manager.handleConnection(connection, 'bot-breakout', 'r', 'tenant.example.edu', 'rk', 'Recorder', undefined, undefined, true, 'secret', 'recorder', 'gone-session', botId);
		for (let i = 0; i < 20; i++) await Promise.resolve();

		expect(connection.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'sessionNotOpen' } });
		expect(getProviderBotJobs).toHaveBeenCalledWith(recorder, botId, { host: 'tenant.example.edu', roomId: 'r' });
		expect(stopProviderJob).toHaveBeenCalledWith(recorder, jobId);
		expect(pendingStops()).toBe(0);
	});

	test('may leave its kind unsaid, as a bot that does several does', async () => {
		const { manager, openRoom, peers } = setup({ verdict: { ...verified, jobTypes: [ 'recorder', 'streamer' ] } as Verdict });

		openRoom().botProviders = [ { ...recorder, jobTypes: [ 'recorder', 'streamer' ] } ];
		await connectJobBot(manager, undefined);

		expect([ ...peers.values() ].find((p) => p.headless)?.botId).toBe(botId);
	});

	test('is refused when the room closes while its provider is asked about it', async () => {
		const { manager, openRoom } = setup({ verdict: verified as Verdict });
		const room = openRoom();

		room.botProviders = [ recorder ];
		getProviderBotJobs.mockImplementationOnce(async () => {
			room.close();

			return [ { jobId, type: 'recorder' } ];
		});

		const connection = await connectJobBot(manager);

		expect(connection.notify).toHaveBeenCalledWith(expect.objectContaining({ method: 'botRejected' }));
	});

	test('comes in as a plain bot when the key belongs to no provider of the room', async () => {
		const { manager, openRoom, peers } = setup({ verdict: verified as Verdict });

		openRoom();
		await connectJobBot(manager);

		expect([ ...peers.values() ].find((p) => p.headless)?.botId).toBeUndefined();
	});

	test('is refused when its kind is not the kind its key is for', async () => {
		const { manager, openRoom, peers } = setup({ verdict: verified as Verdict });

		openRoom().botProviders = [ recorder ];

		const connection = await connectJobBot(manager, 'transcriber');

		expect(connection.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'botTokenRejected' } });
		expect([ ...peers.values() ].some((p) => p.headless)).toBe(false);
	});

	test('is refused once its jobs are over', async () => {
		const { manager, openRoom } = setup({ verdict: verified as Verdict });
		const room = openRoom();

		room.botProviders = [ recorder ];
		await room.botJobs.admit({ botId, credentialId: 7, botType: 'recorder' });
		room.botJobs.stop(jobId);

		const connection = await connectJobBot(manager);

		expect(connection.notify).toHaveBeenCalledWith({ method: 'botRejected', data: { reason: 'jobNotActive' } });
	});

	test('carries no job when the tenant did not vouch for it', async () => {
		const { manager, openRoom, peers } = setup({ verdict: { allowed: true, verified: false } });

		openRoom().botProviders = [ recorder ];
		await connectJobBot(manager);

		expect([ ...peers.values() ].find((p) => p.headless)?.botId).toBeUndefined();
	});
});

describe('a room server that shuts down', () => {
	test('lets go of the bot jobs before anything closes, so they are left with their providers', () => {
		const { manager, openRoom, peers } = setup();
		const room = openRoom();
		const order: string[] = [];

		jest.spyOn(room.botJobs, 'close').mockImplementation((options) => { order.push(options?.keepJobs ? 'jobs kept' : 'jobs stopped'); });
		jest.spyOn(room.peers.items[0], 'close').mockImplementation(() => { order.push('peer'); });

		(manager as unknown as { mediaService: { close: () => void } }).mediaService = { close: jest.fn() };

		peers.set('human', room.peers.items[0]);
		manager.close();

		expect(order.slice(0, 2)).toEqual([ 'jobs kept', 'peer' ]);
	});
});

describe('the providers of a new room', () => {
	const openBy = async (tenantId: number) => {
		const getBotProviders = jest.fn(async () => [ { credentialId: 7, label: 'Acme', jobTypes: [ 'recorder' ], apiUrl: 'https://rec.example.com', apiSecret: 'key' } ]);
		const managementService = {
			getTenantFromFqdn: jest.fn(async () => tenantId),
			getTenant: jest.fn(async () => undefined),
			getRoom: jest.fn(async () => undefined),
			getBotProviders,
		} as unknown as ManagementService;
		const rooms = new Map<string, Room>();
		const manager = new ServerManager({
			mediaService: {} as unknown as MediaService,
			peers: new Map(),
			rooms,
			managedPeers: new Map(),
			managedRooms: new Map(),
			managementService,
		});

		jest.spyOn(Room.prototype, 'addPeer').mockResolvedValue(undefined);
		await manager.handleConnection(makeConnection(), 'human', 'r', 'tenant.example.edu', 'rk', 'Anna');

		const room = rooms.get(`${tenantId}/r`) as Room;

		await room.roomReady;

		return { room, getBotProviders };
	};

	test('are read once for a room of a tenant', async () => {
		const { room, getBotProviders } = await openBy(7);

		expect(getBotProviders).toHaveBeenCalledTimes(1);
		expect(getBotProviders).toHaveBeenCalledWith(7);
		expect(room.botProviders).toHaveLength(1);
	});

	test('are not asked for a room that belongs to no tenant', async () => {
		const { room, getBotProviders } = await openBy(0);

		expect(getBotProviders).not.toHaveBeenCalled();
		expect(room.botProviders).toEqual([]);
	});
});

describe('what a new room learns from its tenant', () => {
	test('its language, and a way to look up the addresses of its people', async () => {
		const getBotRecipients = jest.fn(async () => [ { email: 'a@example.org' } ]);
		const managementService = {
			getTenantFromFqdn: jest.fn(async () => 7),
			getTenant: jest.fn(async () => ({ id: 7, name: 't', locale: 'pl' })),
			getRoom: jest.fn(async () => undefined),
			getBotProviders: jest.fn(async () => []),
			getBotRecipients,
		} as unknown as ManagementService;
		const rooms = new Map<string, Room>();
		const manager = new ServerManager({
			mediaService: {} as unknown as MediaService,
			peers: new Map(),
			rooms,
			managedPeers: new Map(),
			managedRooms: new Map(),
			managementService,
		});

		jest.spyOn(Room.prototype, 'addPeer').mockResolvedValue(undefined);
		await manager.handleConnection(makeConnection(), 'human', 'r', 'tenant.example.edu', 'rk', 'Anna');

		const room = rooms.get('7/r') as Room;

		await room.roomReady;

		expect(room.locale).toBe('pl');
		expect(await room.resolveBotRecipients?.([ '1', '2' ])).toEqual([ { email: 'a@example.org' } ]);
		expect(getBotRecipients).toHaveBeenCalledWith(7, [ '1', '2' ]);
	});

	const roomOf = async (tenant: Record<string, unknown> | undefined): Promise<Room> => {
		const managementService = {
			getTenantFromFqdn: jest.fn(async () => 7),
			getTenant: jest.fn(async () => tenant),
			getRoom: jest.fn(async () => undefined),
			getBotProviders: jest.fn(async () => []),
			getBotRecipients: jest.fn(async () => []),
		} as unknown as ManagementService;
		const rooms = new Map<string, Room>();
		const manager = new ServerManager({
			mediaService: {} as unknown as MediaService,
			peers: new Map(),
			rooms,
			managedPeers: new Map(),
			managedRooms: new Map(),
			managementService,
		});

		jest.spyOn(Room.prototype, 'addPeer').mockResolvedValue(undefined);
		await manager.handleConnection(makeConnection(), 'human', 'r', 'tenant.example.edu', 'rk', 'Anna');

		const room = rooms.get('7/r') as Room;

		await room.roomReady;

		return room;
	};
	const limitOf = async (tenant: Record<string, unknown> | undefined): Promise<number> => (await roomOf(tenant)).maxBotJobs;

	test('whether user details are shown, only when the tenant says so', async () => {
		expect((await roomOf({ id: 7, name: 't', hideUserDetails: false })).showsUserDetails).toBe(true);
		expect((await roomOf({ id: 7, name: 't', hideUserDetails: 0 })).showsUserDetails).toBe(true);
		expect((await roomOf({ id: 7, name: 't', hideUserDetails: true })).showsUserDetails).toBe(false);
		expect((await roomOf({ id: 7, name: 't', hideUserDetails: 1 })).showsUserDetails).toBe(false);
		expect((await roomOf({ id: 7, name: 't' })).showsUserDetails).toBe(false);
		expect((await roomOf(undefined)).showsUserDetails).toBe(false);
	});

	test('how many bot jobs a room may run at the same time, a tenant may lower it', async () => {
		expect(await limitOf({ id: 7, name: 't', maxBotJobsPerRoom: 5 })).toBe(5);
		expect(await limitOf({ id: 7, name: 't', maxBotJobsPerRoom: '5' })).toBe(5);
		expect(await limitOf({ id: 7, name: 't', maxBotJobsPerRoom: MAX_ACTIVE_BOT_JOBS })).toBe(MAX_ACTIVE_BOT_JOBS);
	});

	test('a tenant never raises it above the server, whatever its row says', async () => {
		expect(await limitOf({ id: 7, name: 't', maxBotJobsPerRoom: 25 })).toBe(MAX_ACTIVE_BOT_JOBS);
		expect(await limitOf({ id: 7, name: 't', maxBotJobsPerRoom: 5000 })).toBe(MAX_ACTIVE_BOT_JOBS);
	});

	test('the server value, when the tenant sets none that is usable', async () => {
		for (const tenant of [ undefined, { id: 7, name: 't' }, { id: 7, name: 't', maxBotJobsPerRoom: null }, { id: 7, name: 't', maxBotJobsPerRoom: 0 }, { id: 7, name: 't', maxBotJobsPerRoom: 2.5 }, { id: 7, name: 't', maxBotJobsPerRoom: 'many' }, { id: 7, name: 't', maxBotJobsPerRoom: true } ])
			expect(await limitOf(tenant)).toBe(MAX_ACTIVE_BOT_JOBS);
	});

	test('the server value from the config, which is also the most a tenant may set', async () => {
		const config = getConfig();

		config.maxBotJobsPerRoom = 20;

		try {
			expect(await limitOf({ id: 7, name: 't' })).toBe(20);
			expect(await limitOf({ id: 7, name: 't', maxBotJobsPerRoom: 15 })).toBe(15);
			expect(await limitOf({ id: 7, name: 't', maxBotJobsPerRoom: 25 })).toBe(20);

			config.maxBotJobsPerRoom = 3;
			expect(await limitOf({ id: 7, name: 't', maxBotJobsPerRoom: 5 })).toBe(3);
		} finally {
			delete config.maxBotJobsPerRoom;
		}
	});

	test('the default, when the config value is one the config check would have refused', async () => {
		const config = getConfig();

		try {
			for (const value of [ 0, -1, 101, 2.5 ]) {
				config.maxBotJobsPerRoom = value;
				expect(await limitOf({ id: 7, name: 't' })).toBe(MAX_ACTIVE_BOT_JOBS);
			}
		} finally {
			delete config.maxBotJobsPerRoom;
		}
	});
});

describe('a bot that comes back after a long disconnect', () => {
	const connect = (manager: ServerManager, peerId: string) => manager.handleConnection(makeConnection(), peerId, 'r', 'tenant.example.edu', 'same-key', 'Recorder', undefined, undefined, true);

	test('is not taken for a returning one when it was never let in', async () => {
		const { manager, openRoom, peers } = setup({ verdict: { allowed: true, verified: false } });
		const room = openRoom();

		await connect(manager, 'first');
		peers.get('first')?.close();
		await connect(manager, 'second');

		expect(room.addPeer).toHaveBeenLastCalledWith(peers.get('second'), false);
	});

	test('is not taken for a returning one under a new peer id when it is not verified', async () => {
		const { manager, openRoom, peers } = setup({ verdict: { allowed: true, verified: false } });
		const room = openRoom();

		await connect(manager, 'first');

		const first = peers.get('first') as Peer;

		first.admitted = true;
		first.close();
		await connect(manager, 'second');

		// The headless flag is the client's own claim; any client could use it to get back in.
		expect(room.addPeer).toHaveBeenLastCalledWith(peers.get('second'), false);
	});

	test('is admitted again when it had been let in', async () => {
		const { manager, openRoom, peers } = setup({ verdict: { allowed: true, verified: true } });
		const room = openRoom();

		await connect(manager, 'first');

		const first = peers.get('first') as Peer;

		first.admitted = true;
		first.close();
		await connect(manager, 'second');

		expect(room.addPeer).toHaveBeenLastCalledWith(peers.get('second'), true);
	});
});

describe('a participant that comes back as a bot', () => {
	test('waits in the lobby of a room locked since it left', async () => {
		const { manager, openRoom, peers } = setup({ verdict: { allowed: true, verified: false } });
		const room = openRoom();

		await manager.handleConnection(makeConnection(), 'former', 'r', 'tenant.example.edu', 'fk', 'Name');

		const former = peers.get('former') as Peer;

		former.admitted = true;
		former.permissions = [ 'SHARE_AUDIO' ];
		former.close();
		room.locked = true;

		jest.mocked(room.addPeer).mockRestore();
		const addPeer = jest.spyOn(room, 'addPeer');

		jest.spyOn(room as unknown as { assignRouter: () => Promise<void> }, 'assignRouter').mockResolvedValue(undefined);

		await manager.handleConnection(makeConnection(), 'former', 'r', 'tenant.example.edu', 'fk', 'Name', undefined, undefined, true);
		await new Promise((resolve) => setImmediate(resolve));

		const returning = peers.get('former') as Peer;

		// A participant's cached rights are not redeemed by a headless connection.
		expect(addPeer).toHaveBeenCalledWith(returning, false);
		expect(room.lobbyPeers.items).toContain(returning);
		expect(room.pendingPeers.items).not.toContain(returning);
		expect(returning.admitted).toBe(false);
	});
});
