import { List } from 'edumeet-common';
import {
	allPermissions,
	permittedProducer,
	Permission,
	updatePeerPermissions,
} from '../../../src/common/authorization';
import { MediaSourceType } from '../../../src/common/types';
import { Peer } from '../../../src/Peer';
import Room from '../../../src/Room';

const PRESENTER_PERMISSIONS = [
	Permission.SHARE_AUDIO,
	Permission.SHARE_VIDEO,
	Permission.SHARE_SCREEN,
	Permission.SHARE_EXTRA_VIDEO,
	Permission.SEND_CHAT,
];

const peerWith = (permissions: Permission[]) => ({
	permissions,
	hasPermission: (p: Permission) => permissions.includes(p),
}) as unknown as Peer;

const makePeer = (overrides: Record<string, unknown> = {}): Peer => {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const peer: any = {
		managedId: 'user1',
		groupIds: [],
		permissions: [] as string[],
		notify: jest.fn(),
		hasPermission: (p: string) => peer.permissions.includes(p),
	};

	Object.assign(peer, overrides);

	return peer as unknown as Peer;
};

const makeRoom = (overrides: Record<string, unknown> = {}): Room => ({
	managedId: 'room1',
	owners: [],
	userRoles: [],
	groupRoles: [],
	defaultRole: undefined,
	lobbyPeers: List<Peer>(),
	peers: List<Peer>(),
	participants: [] as Peer[],
	promotePeer: jest.fn(),
	...overrides,
}) as unknown as Room;

const kindOf = (source: MediaSourceType): string =>
	([ MediaSourceType.MIC, MediaSourceType.SCREENAUDIO, MediaSourceType.EXTRAAUDIO ].includes(source) ? 'audio' : 'video');

describe('permittedProducer() - view-only audience cannot publish', () => {
	const sources = [
		MediaSourceType.MIC,
		MediaSourceType.WEBCAM,
		MediaSourceType.SCREEN,
		MediaSourceType.SCREENAUDIO,
		MediaSourceType.EXTRAVIDEO,
		MediaSourceType.EXTRAAUDIO,
	];

	test.each(sources)('Webinar Participant (no SHARE_*) is rejected for %s', (source) => {
		const participant = peerWith([ Permission.SEND_CHAT ]);

		expect(() => permittedProducer(source, kindOf(source), participant)).toThrow('peer not authorized');
	});

	test.each(sources)('Presenter is allowed to publish %s', (source) => {
		const presenter = peerWith(PRESENTER_PERMISSIONS);

		expect(() => permittedProducer(source, kindOf(source), presenter)).not.toThrow();
	});

	test('Invalid source is rejected', () => {
		const presenter = peerWith(PRESENTER_PERMISSIONS);

		expect(() => permittedProducer('bogus' as MediaSourceType, 'audio', presenter))
			.toThrow('invalid producer source');
		expect(() => permittedProducer('constructor' as MediaSourceType, 'audio', presenter))
			.toThrow('invalid producer source');
	});

	test.each(sources)('%s takes only its own media kind, whatever the permissions', (source) => {
		const presenter = peerWith(PRESENTER_PERMISSIONS);
		const other = kindOf(source) === 'audio' ? 'video' : 'audio';

		expect(() => permittedProducer(source, other, presenter)).toThrow('invalid producer kind');
		expect(() => permittedProducer(source, undefined, presenter)).toThrow('invalid producer kind');
	});

	test('a participant with a video right but no audio right cannot send audio under a video label', () => {
		const presenter = peerWith([ Permission.SHARE_VIDEO, Permission.SHARE_SCREEN, Permission.SHARE_EXTRA_VIDEO ]);

		for (const source of [ MediaSourceType.WEBCAM, MediaSourceType.SCREEN, MediaSourceType.EXTRAVIDEO ])
			expect(() => permittedProducer(source, 'audio', presenter)).toThrow('invalid producer kind');
		expect(() => permittedProducer(MediaSourceType.MIC, 'audio', presenter)).toThrow('peer not authorized');
	});
});

describe('updatePeerPermissions() - webinar roles', () => {
	test('Organizer (room owner) receives all permissions', () => {
		const peer = makePeer({ managedId: 'owner1' });
		const room = makeRoom({ managedId: 'room1', owners: [ { userId: 'owner1' } ] });

		updatePeerPermissions(room, peer);

		expect(new Set(peer.permissions)).toEqual(new Set(allPermissions));
	});

	test('Presenter receives exactly the assigned role permissions (no moderation)', () => {
		const peer = makePeer({ managedId: 'pres1' });
		const room = makeRoom({
			managedId: 'room1',
			userRoles: [ {
				userId: 'pres1',
				role: { permissions: PRESENTER_PERMISSIONS.map((name) => ({ name })) },
			} ],
		});

		updatePeerPermissions(room, peer);

		expect(new Set(peer.permissions)).toEqual(new Set(PRESENTER_PERMISSIONS));
		expect(peer.hasPermission(Permission.MODERATE_ROOM)).toBe(false);
	});

	test('Webinar Participant receives only the view-only default role and cannot publish', () => {
		const peer = makePeer({ managedId: 'aud1' });
		const room = makeRoom({
			managedId: 'room1',
			defaultRole: { permissions: [ { name: Permission.SEND_CHAT } ] },
		});

		updatePeerPermissions(room, peer);

		expect(peer.permissions).toEqual([ Permission.SEND_CHAT ]);

		[ Permission.SHARE_AUDIO, Permission.SHARE_VIDEO, Permission.SHARE_SCREEN, Permission.SHARE_EXTRA_VIDEO ]
			.forEach((p) => expect(peer.hasPermission(p)).toBe(false));

		// The computed role must actually block publishing.
		expect(() => permittedProducer(MediaSourceType.MIC, 'audio', peer)).toThrow('peer not authorized');
		expect(() => permittedProducer(MediaSourceType.WEBCAM, 'video', peer)).toThrow('peer not authorized');
	});
});

describe('updatePeerPermissions() - headless peers', () => {
	test('A headless peer gets the bot profile even when it is the room owner', () => {
		const peer = makePeer({ managedId: 'owner1', headless: true });
		const room = makeRoom({ managedId: 'room1', owners: [ { userId: 'owner1' } ] });

		updatePeerPermissions(room, peer);

		expect(peer.permissions).toEqual([]);
		expect(() => permittedProducer(MediaSourceType.MIC, 'audio', peer)).toThrow('peer not authorized');
	});

	test('A verified bot gets the lock bypass and nothing else', () => {
		const peer = makePeer({ managedId: 'owner1', headless: true, botVerified: true });
		const room = makeRoom({ managedId: 'room1', owners: [ { userId: 'owner1' } ] });

		updatePeerPermissions(room, peer);

		expect(peer.permissions).toEqual([ Permission.BYPASS_ROOM_LOCK ]);
		expect(() => permittedProducer(MediaSourceType.WEBCAM, 'video', peer)).toThrow('peer not authorized');
	});

	test('A headless peer joining an unmanaged room first does not become its admin', () => {
		const bot = makePeer({ managedId: undefined, headless: true });
		const room = makeRoom({ managedId: undefined });

		updatePeerPermissions(room, bot);

		expect(bot.permissions).toEqual([]);
	});

	test('The first participant after a headless peer still becomes the admin of an unmanaged room', () => {
		const bot = makePeer({ managedId: undefined, headless: true });
		const human = makePeer({ managedId: undefined });
		const room = makeRoom({ managedId: undefined });

		room.peers.add(bot);
		updatePeerPermissions(room, human);

		expect(human.hasPermission(Permission.MODERATE_ROOM)).toBe(true);
		expect(human.hasPermission(Permission.BYPASS_ROOM_LOCK)).toBe(false);
	});
});

describe('updatePeerPermissions() - lobby list', () => {
	const waiting = { id: 'waiting', peerInfo: { id: 'waiting' } } as unknown as Peer;
	const promoterRoom = (): Room => makeRoom({
		managedId: 'room1',
		userRoles: [ {
			userId: 'mod1',
			role: { permissions: [ { name: Permission.PROMOTE_PEER } ] },
		} ],
	});

	test('A peer in the room that gains the promote permission is handed the current lobby list', () => {
		const peer = makePeer({ managedId: 'mod1' });
		const room = promoterRoom();

		room.lobbyPeers.add(waiting);
		room.peers.add(peer);

		updatePeerPermissions(room, peer);

		expect(peer.notify).toHaveBeenCalledWith({ method: 'parkedPeers', data: { lobbyPeers: [ waiting.peerInfo ] } });
	});

	test('A peer that is not in the room yet gets no lobby list, so nothing stale survives its own stay in the lobby', () => {
		const peer = makePeer({ managedId: 'mod1' });
		const room = promoterRoom();

		room.lobbyPeers.add(waiting);

		updatePeerPermissions(room, peer);

		expect(peer.hasPermission(Permission.PROMOTE_PEER)).toBe(true);
		expect(peer.notify).not.toHaveBeenCalled();

		updatePeerPermissions(room, peer, true);

		expect(peer.notify).not.toHaveBeenCalled();
		expect(room.promotePeer).not.toHaveBeenCalled();
	});
});
