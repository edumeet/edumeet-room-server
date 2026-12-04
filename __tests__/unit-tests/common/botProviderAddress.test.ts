import 'jest';
import net from 'net';
import { startProviderJob, stopProviderJob, getProviderBotJobs } from '../../../src/common/botProviderClient';
import { asBotProviders, BotProvider } from '../../../src/common/botProfile';
import { isOwnNetworkAddress } from '../../../src/common/egress';
import { getConfig } from '../../../src/Config';

const job = { jobId: 'j1', type: 'recorder' as const, botId: 'b1', room: { url: 'https://meet.example.org/r', host: 'meet.example.org', roomId: 'r', sessionId: 's', mainSessionId: 's' } };

let server: net.Server;
let port: number;
let connections = 0;
const sockets = new Set<net.Socket>();

beforeAll(async () => {
	server = net.createServer((socket) => {
		connections++;
		sockets.add(socket);
		socket.on('error', () => undefined);
		// Not TLS: a client that gets here fails the handshake, but it got here.
		socket.end();
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	port = (server.address() as net.AddressInfo).port;
});

afterAll(async () => {
	sockets.forEach((s) => s.destroy());
	await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
	connections = 0;
	getConfig().botProviderPrivateHosts = undefined;
});

const provider = (apiUrl: string): BotProvider => ({ credentialId: 3, label: 'P', jobTypes: [ 'recorder' ], apiUrl, apiSecret: 'k' });

describe('bot provider addresses on the room server\'s own networks', () => {
	test.each([ 'localhost', '127.0.0.1', '[::ffff:127.0.0.1]', '[::1]' ])('makes no connection to %s, and does not try again', async (host) => {
		const target = provider(`https://${host}:${port}`);

		await expect(startProviderJob(target, job)).rejects.toMatchObject({ message: 'provider address is not allowed', retryable: false });
		await expect(stopProviderJob(target, 'j1')).rejects.toMatchObject({ message: 'provider address is not allowed', retryable: false });
		await expect(getProviderBotJobs(target, 'b1', { host: 'h', roomId: 'r' })).rejects.toThrow('provider address is not allowed');
		expect(connections).toBe(0);
	});

	test('calls a host the operator allows', async () => {
		getConfig().botProviderPrivateHosts = [ 'LOCALHOST' ];

		await expect(startProviderJob(provider(`https://localhost:${port}`), job)).rejects.toMatchObject({ message: 'provider request failed', retryable: true });
		expect(connections).toBe(1);
	});

	test.each([ '/x#', '/x?', '/x?a=1', '/x#y' ])('never fetches an address that ends in %s, also on an allowed host', async (tail) => {
		getConfig().botProviderPrivateHosts = [ 'localhost' ];

		await expect(startProviderJob(provider(`https://localhost:${port}${tail}`), job)).rejects.toThrow('provider url is not valid');
		await expect(stopProviderJob(provider(`https://localhost:${port}${tail}`), 'j1')).rejects.toThrow('provider url is not valid');
		expect(connections).toBe(0);
	});

	test('leaves out a provider whose address carries a query or fragment', () => {
		const row = (apiUrl: string) => ({ credentialId: 1, label: 'P', jobTypes: [ 'recorder' ], apiUrl, apiSecret: 'k' });

		expect(asBotProviders([ row('https://p.example.com/x#'), row('https://p.example.com/x?'), row('https://p.example.com/x') ]).map((p) => p.apiUrl))
			.toEqual([ 'https://p.example.com/x' ]);
	});

	test('counts loopback, private, link-local, CGNAT and mapped addresses as its own', () => {
		for (const address of [ '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::1' ])
			expect([ address, isOwnNetworkAddress(address) ]).toEqual([ address, true ]);

		for (const address of [ '192.0.2.1', '198.51.100.7', '2001:db8::1', '8.8.8.8' ])
			expect([ address, isOwnNetworkAddress(address) ]).toEqual([ address, false ]);
	});
});
