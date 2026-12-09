import { SocketMessage } from 'edumeet-common';
import { readFileSync } from 'fs';
import https from 'node:https';
import { AddressInfo } from 'net';
import path from 'path';
import { Server as IOServer } from 'socket.io';

/* eslint-disable no-unused-vars */
export type Respond = (serverError: unknown, data: unknown) => void;

// What a media node answers a request with. Call respond(null, data) to answer, or
// respond('Server error', null) to fail the request the way a media node does.
export type RequestHandler = (request: SocketMessage, respond: Respond, connection: number) => void;
/* eslint-enable no-unused-vars */

export interface FakeMediaNodeOptions {
	// What the node announces on connect. mediaNodeReady is what lets
	// MediaNodeConnection.ready settle; null makes the server accept the socket and stay
	// silent, so the client is left to time out.
	greeting?: SocketMessage | null;
	onRequest?: RequestHandler;
	// Set: the node closes every connection that does not present this secret in the
	// address, as media nodes before edumeet-media-node #73 do.
	querySecret?: string;
}

export const readyGreeting: SocketMessage = { method: 'mediaNodeReady', data: { workers: 2, load: 1 } };
export const drainGreeting: SocketMessage = { method: 'mediaNodeDrain' };

export interface FakeMediaNode {
	host: string;
	port: number;
	url: string;
	connections: number;
	// The secret each connection presented in its handshake body (auth).
	secrets: unknown[];
	// The secret each connection presented in the address (query).
	querySecrets: unknown[];
	// Read on every connection, so a test can take the node down and bring it back.
	greeting: SocketMessage | null;
	close: () => Promise<void>;
}

const certs = () => ({
	cert: readFileSync(path.join(process.cwd(), './certs/edumeet-demo-cert.pem')),
	key: readFileSync(path.join(process.cwd(), './certs/edumeet-demo-key.pem'))
});

// A socket.io server that speaks just enough of the media node protocol for the room
// server to talk to it: it greets with mediaNodeReady and answers requests the way the
// test asks it to. Port 0 lets the OS pick a free one, so parallel suites cannot clash.
export const startFakeMediaNode = async ({ greeting = readyGreeting, onRequest, querySecret }: FakeMediaNodeOptions = {}): Promise<FakeMediaNode> => {
	const httpsServer = https.createServer(certs());

	await new Promise<void>((resolve) => httpsServer.listen({ host: '127.0.0.1', port: 0 }, resolve));

	const { address, port } = httpsServer.address() as AddressInfo;
	const ioServer = new IOServer(httpsServer);
	const node: FakeMediaNode = {
		host: address,
		port,
		url: `wss://${address}:${port}`,
		connections: 0,
		secrets: [],
		querySecrets: [],
		greeting,
		close: async () => {
			ioServer.disconnectSockets(true);
			await new Promise<void>((resolve) => ioServer.close(() => resolve()));
			await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
		}
	};

	ioServer.on('connection', (socket) => {
		const connection = ++node.connections;

		node.secrets.push(socket.handshake.auth.secret);
		node.querySecrets.push(socket.handshake.query.secret);

		if (querySecret !== undefined && socket.handshake.query.secret !== querySecret)
			return socket.disconnect(true);

		if (node.greeting) socket.emit('notification', node.greeting);

		socket.on('request', (request: SocketMessage, respond: Respond) => onRequest?.(request, respond, connection));
	});

	return node;
};

// A TLS port that accepts the socket but never speaks socket.io, so a connection
// attempt neither succeeds nor is refused: the client is left to time out.
export const startSilentPort = async (): Promise<{ host: string, port: number, close: () => Promise<void> }> => {
	const httpsServer = https.createServer(certs(), (_req, res) => res.writeHead(400).end());

	await new Promise<void>((resolve) => httpsServer.listen({ host: '127.0.0.1', port: 0 }, resolve));

	const { address, port } = httpsServer.address() as AddressInfo;

	return {
		host: address,
		port,
		close: async () => { await new Promise<void>((resolve) => httpsServer.close(() => resolve())); }
	};
};

// Waits for a condition the code under test reaches on its own, without pinning the test
// to a sleep length.
export const until = async (what: () => boolean, timeoutMs = 10000): Promise<void> => {
	const deadline = Date.now() + timeoutMs;

	while (!what()) {
		if (Date.now() > deadline) throw new Error('condition was not reached in time');

		await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
	}
};
