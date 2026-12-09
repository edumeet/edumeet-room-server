import 'jest';
import { Logger } from 'edumeet-common';
import { ConnectionError, DrainingError, MediaNodeConnection, TimeoutError } from '../../../src/media/MediaNodeConnection';
import { drainGreeting, startFakeMediaNode, startSilentPort } from './fakeMediaNode';

/**
 * No external dependencies: every case runs against a socket.io server this suite
 * starts itself on a free port.
 */

jest.setTimeout(30000);

test('a connection can be closed before it is ready', () => {
	const sut = new MediaNodeConnection({ url: 'wss://127.0.0.1:1', timeout: 500 });

	expect(sut.closed).toBe(false);
	sut.close();
	expect(sut.closed).toBe(true);
});

test('a media node that never answers leaves the connection with a timeout', async () => {
	const silent = await startSilentPort();
	const sut = new MediaNodeConnection({ url: `wss://${silent.host}:${silent.port}`, timeout: 500 });

	// ready never rejects: it is a safePromise, so it resolves to [ error, value ].
	const [ error ] = await sut.ready;

	expect(error).toBeInstanceOf(TimeoutError);
	expect(error?.message).toContain('connection timed out');

	sut.close();
	await silent.close();
});

test('a media node that greets makes the connection ready', async () => {
	const node = await startFakeMediaNode();
	const sut = new MediaNodeConnection({ url: node.url, timeout: 3000 });

	const [ error ] = await sut.ready;

	expect(error).toBeNull();

	sut.close();
	await node.close();
});

test('the secret reaches the media node but not the log', async () => {
	const logged: unknown[] = [];
	const debug = Object.getOwnPropertyDescriptor(Logger.prototype, 'debug') as PropertyDescriptor;

	Object.defineProperty(Logger.prototype, 'debug', { configurable: true, get: () => (...args: unknown[]) => logged.push(args) });

	const node = await startFakeMediaNode();
	const sut = new MediaNodeConnection({ url: node.url, secret: 'top-secret', timeout: 3000 });

	const [ error ] = await sut.ready;

	Object.defineProperty(Logger.prototype, 'debug', debug);

	expect(error).toBeNull();
	expect(node.secrets).toEqual([ 'top-secret' ]);
	// Never in the address, where a proxy in front of the media node would log it.
	expect(node.querySecrets).toEqual([ undefined ]);
	expect(logged.length).toBeGreaterThan(0);
	expect(JSON.stringify(logged)).not.toContain('top-secret');

	sut.close();
	await node.close();
});

test('a media node that wants the secret in the address says why it refused', async () => {
	// A media node of 4.2-20261205-stable or older: it reads the secret from the query only.
	const node = await startFakeMediaNode({ querySecret: 'top-secret' });
	const sut = new MediaNodeConnection({ url: node.url, secret: 'top-secret', timeout: 3000 });

	const [ error ] = await sut.ready;

	expect(error).toBeInstanceOf(ConnectionError);
	expect(error?.message).toContain('wrong secret, or a media node of 4.2-20261205-stable or older');
	expect(error?.message).not.toContain('top-secret');
	expect(sut.closed).toBe(true);

	await node.close();
});

test('a media node that is draining is reported as such, not as a timeout', async () => {
	// The node greets with a drain notice instead of readiness.
	const node = await startFakeMediaNode({ greeting: drainGreeting });
	const sut = new MediaNodeConnection({ url: node.url, timeout: 3000 });
	const draining = new Promise<void>((resolve) => sut.once('draining', () => resolve()));

	const [ error ] = await sut.ready;

	expect(error).toBeInstanceOf(DrainingError);
	await draining;

	sut.close();
	await node.close();
});
