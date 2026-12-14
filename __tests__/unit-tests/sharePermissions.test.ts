import 'jest';
import { Peer, PeerContext } from '../../src/Peer';
import { Producer } from '../../src/media/Producer';
import { Permission } from '../../src/common/authorization';
import { createMediaMiddleware } from '../../src/middlewares/mediaMiddleware';
import Room from '../../src/Room';

const ALL_SHARE = [ Permission.SHARE_AUDIO, Permission.SHARE_VIDEO, Permission.SHARE_SCREEN, Permission.SHARE_EXTRA_VIDEO ];

const created: Peer[] = [];

afterEach(() => {
	for (const peer of created.splice(0)) if (!peer.closed) peer.close();
	jest.clearAllMocks();
});

describe('taking a share permission away', () => {
	const producer = (source: string, kind: string) =>
		({ id: `${source}-${kind}`, appData: { source }, kind, close: jest.fn() });

	const peerSharing = (...producers: ReturnType<typeof producer>[]): Peer => {
		const peer = new Peer({ id: `p-${created.length}`, sessionId: 's', reconnectKey: 'k' });

		jest.spyOn(peer, 'notify').mockImplementation(() => undefined);
		created.push(peer);
		peer.permissions = [ Permission.SEND_CHAT, ...ALL_SHARE ];
		producers.forEach((p) => peer.producers.set(p.id, p as unknown as Producer));

		return peer;
	};

	test('SHARE_EXTRA_VIDEO closes the extra video and its sound', () => {
		const extraVideo = producer('extravideo', 'video');
		const extraAudio = producer('extraaudio', 'audio');
		const mic = producer('mic', 'audio');
		const peer = peerSharing(extraVideo, extraAudio, mic);

		peer.permissions = [ Permission.SEND_CHAT, Permission.SHARE_AUDIO, Permission.SHARE_VIDEO, Permission.SHARE_SCREEN ];

		expect(extraVideo.close).toHaveBeenCalled();
		expect(extraAudio.close).toHaveBeenCalled();
		expect(mic.close).not.toHaveBeenCalled();
	});

	test('each share permission closes exactly what it allows, as when producing', () => {
		const cases: Array<[ Permission, string[] ]> = [
			[ Permission.SHARE_AUDIO, [ 'mic', 'screenaudio' ] ],
			[ Permission.SHARE_VIDEO, [ 'webcam' ] ],
			[ Permission.SHARE_SCREEN, [ 'screen' ] ],
			[ Permission.SHARE_EXTRA_VIDEO, [ 'extravideo', 'extraaudio' ] ],
		];

		for (const [ removed, closedSources ] of cases) {
			const producers = [
				producer('mic', 'audio'), producer('screenaudio', 'audio'), producer('webcam', 'video'),
				producer('screen', 'video'), producer('extravideo', 'video'), producer('extraaudio', 'audio'),
			];
			const peer = peerSharing(...producers);

			peer.permissions = [ Permission.SEND_CHAT, ...ALL_SHARE.filter((p) => p !== removed) ];

			const closed = producers.filter((p) => p.close.mock.calls.length > 0).map((p) => p.appData.source);

			expect({ removed, closed }).toEqual({ removed, closed: closedSources });
		}
	});

	test('a permission that is not about sharing closes nothing', () => {
		const mic = producer('mic', 'audio');
		const webcam = producer('webcam', 'video');
		const peer = peerSharing(mic, webcam);

		peer.permissions = ALL_SHARE;

		expect(mic.close).not.toHaveBeenCalled();
		expect(webcam.close).not.toHaveBeenCalled();
	});
});

describe('producing', () => {
	const next = jest.fn();

	const setup = (source: string, kind: string, revokeWhileCreating = false, reused = false, closed = false) => {
		let permitted = true;
		const producer = { id: 'new', appData: { source }, closed, once: jest.fn(), on: jest.fn(), close: jest.fn() };
		const produceDeduped = jest.fn(async () => {
			if (revokeWhileCreating) permitted = false;

			return { producer, reused };
		});
		const peer = {
			id: 'p1',
			hasPermission: jest.fn(() => permitted),
			producingTransport: { produceDeduped },
			producers: new Map(),
			notify: jest.fn(),
		};
		const room = { sessionId: 's1', getPeers: jest.fn(() => []) } as unknown as Room;
		const context = {
			peer,
			message: { method: 'produce', data: { sessionId: 's1', kind, rtpParameters: { encodings: [] }, appData: { source } } },
			response: {},
			handled: false,
		} as unknown as PeerContext;

		return { sut: createMediaMiddleware({ room }), context, producer, produceDeduped, peer, room };
	};

	test.each([ 'webcam', 'screen', 'extravideo' ])('audio under the label %s is refused before the media node is asked', async (source) => {
		const { sut, context, produceDeduped } = setup(source, 'audio');

		await expect(sut(context, next)).rejects.toThrow('invalid producer kind');
		expect(produceDeduped).not.toHaveBeenCalled();
	});

	test('a permission taken away while the media node creates the producer closes it before anyone gets it', async () => {
		const { sut, context, producer, peer, room } = setup('mic', 'audio', true);

		await expect(sut(context, next)).rejects.toThrow('peer not authorized');
		expect(producer.close).toHaveBeenCalled();
		expect(peer.producers.size).toBe(0);
		expect(room.getPeers).not.toHaveBeenCalled();
	});

	test('a retry whose first call closed the producer gets an error, not the id of a closed producer', async () => {
		const { sut, context } = setup('mic', 'audio', true, true, true);

		await expect(sut(context, next)).rejects.toThrow('producer closed');
		expect(context.response).toEqual({});
	});

	test('a retry of a producer that is still open gets its id', async () => {
		const { sut, context } = setup('mic', 'audio', false, true, false);

		await sut(context, next);
		expect(context.response).toEqual({ id: 'new' });
	});

	test('a permission that stays lets the producer through', async () => {
		const { sut, context, producer, peer } = setup('mic', 'audio');

		await sut(context, next);
		expect(producer.close).not.toHaveBeenCalled();
		expect(peer.producers.get('new')).toBe(producer);
		expect(context.handled).toBe(true);
	});
});
