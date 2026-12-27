import 'jest';
import Room from '../../src/Room';
import { AttendanceReport } from '../../src/Attendance';
import { Peer } from '../../src/Peer';
import MediaService from '../../src/MediaService';

const created: Peer[] = [];
const rooms: Room[] = [];

const makePeer = (displayName: string, headless = false): Peer => {
	const peer = new Peer({ id: `p-${created.length}`, sessionId: 's', reconnectKey: 'k', displayName, headless });

	jest.spyOn(peer, 'notify').mockImplementation(() => undefined);
	created.push(peer);

	return peer;
};

const makeRoom = (attendanceDays?: number) => {
	const room = new Room({ id: 'r', tenantId: 1, mediaService: {} as unknown as MediaService });
	const reports: AttendanceReport[] = [];

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	jest.spyOn(room as any, 'assignRouter').mockResolvedValue(undefined);
	room.managedId = '7';
	room.locked = false;
	room.attendanceDays = attendanceDays;
	room.reportAttendance = jest.fn(async (report: AttendanceReport) => {
		reports.push(report);

		return true;
	});
	room.resolveRoomReady();
	rooms.push(room);

	return { room, reports };
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

const enter = async (room: Room, peer: Peer): Promise<void> => {
	await room.addPeer(peer);
	if (room.pendingPeers.items.includes(peer)) room.joinPeer(peer);
};

const told = (peer: Peer, method: string) => (peer.notify as jest.Mock).mock.calls.find(([ n ]) => n.method === method)?.[0].data;

afterEach(async () => {
	for (const peer of created.splice(0)) if (!peer.closed) peer.close();
	for (const room of rooms.splice(0)) room.close();
	await settle();
	jest.restoreAllMocks();
});

describe('Room and its attendance list', () => {
	test('lists the people who joined, once the last one has left', async () => {
		const { room, reports } = makeRoom(180);
		const kate = makePeer('Kate');
		const tom = makePeer('Tom');

		await enter(room, kate);
		await enter(room, tom);
		kate.close();
		expect(reports).toHaveLength(0);
		tom.close();
		await settle();

		expect(room.closed).toBe(true);
		expect(reports).toHaveLength(1);
		expect(reports[0].people.map(({ name }) => name)).toEqual([ 'Kate', 'Tom' ]);
		expect(reports[0].endedAt).toBeDefined();
	});

	test('tells people that a list is kept when they are let in, and does not tell bots', async () => {
		const { room } = makeRoom(180);
		const kate = makePeer('Kate');
		const bot = makePeer('Recorder', true);

		await enter(room, kate);
		await room.addPeer(bot);

		expect(told(kate, 'roomReady').attendanceDays).toBe(180);
		expect(told(bot, 'roomReady').attendanceDays).toBeUndefined();
	});

	test('leaves out bots and people who only waited in the lobby or never joined', async () => {
		const { room, reports } = makeRoom(180);
		const kate = makePeer('Kate');

		await enter(room, kate);
		await enter(room, makePeer('Recorder', true));
		await room.addPeer(makePeer('Undecided'));
		room.locked = true;
		await enter(room, makePeer('Waiting'));
		room.close();
		await settle();

		expect(reports).toHaveLength(1);
		expect(reports[0].people.map(({ name }) => name)).toEqual([ 'Kate' ]);
	});

	test('starts another list when a new meeting begins in a room kept open by its lobby', async () => {
		const { room, reports } = makeRoom(180);
		const kate = makePeer('Kate');
		const waiting = makePeer('Waiting');

		await enter(room, kate);
		await room.addPeer(waiting);
		kate.close();
		await settle();
		expect(room.closed).toBe(false);

		room.joinPeer(waiting);
		waiting.close();
		await settle();

		expect(reports.map(({ people }) => people.map(({ name }) => name))).toEqual([ [ 'Kate' ], [ 'Waiting' ] ]);
		expect(reports[0].sessionId).not.toBe(reports[1].sessionId);
	});

	test('names the meeting of a meetings-only room', async () => {
		const { room, reports } = makeRoom(180);
		const kate = makePeer('Kate');

		room.activeMeetingToken = 'TOKEN';
		await enter(room, kate);
		kate.close();
		await settle();

		expect(reports[0].meetingToken).toBe('TOKEN');
	});

	test('without the setting it reports nothing and tells nobody', async () => {
		const { room } = makeRoom(undefined);
		const kate = makePeer('Kate');

		await room.addPeer(kate);
		room.joinPeer(kate);
		expect(told(kate, 'roomReady').attendanceDays).toBeUndefined();
		kate.close();
		await settle();

		expect(room.reportAttendance).not.toHaveBeenCalled();
	});
});
