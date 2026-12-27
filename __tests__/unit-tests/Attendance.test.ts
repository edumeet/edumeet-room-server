import 'jest';
import Attendance, {
	ATTENDANCE_ALIVE_INTERVAL,
	ATTENDANCE_REPORT_INTERVAL,
	ATTENDANCE_RETRY_FOR,
	AttendanceReport
} from '../../src/Attendance';
import { Peer } from '../../src/Peer';

const created: Peer[] = [];

const makePeer = (displayName: string, managedId?: string): Peer => {
	const peer = new Peer({ id: `p-${created.length}`, sessionId: 's', reconnectKey: 'k', displayName, managedId });

	created.push(peer);

	return peer;
};

const setup = (answer: () => Promise<boolean> | undefined = async () => true) => {
	const reports: AttendanceReport[] = [];
	const send = jest.fn((report: AttendanceReport) => {
		reports.push(report);

		return answer();
	});

	return { reports, send, attendance: new Attendance({ roomId: 'r', send }) };
};

const timersOfTheList = () => {
	created.splice(0).forEach((peer) => peer.close());

	return jest.getTimerCount();
};

const names = (report: AttendanceReport) => report.people.map(({ name }) => name);

beforeEach(() => {
	jest.useFakeTimers({ now: 1_000_000 });
});

afterEach(() => {
	for (const peer of created.splice(0)) if (!peer.closed) peer.close();
	jest.useRealTimers();
});

describe('Attendance', () => {
	test('reports everyone who joined or left since the last report together, once a minute', async () => {
		const { attendance, reports } = setup();
		const kate = makePeer('Kate', '7');
		const tom = makePeer('Tom');

		attendance.join(kate);
		await jest.advanceTimersByTimeAsync(10_000);
		attendance.join(tom);
		expect(reports).toHaveLength(0);

		await jest.advanceTimersByTimeAsync(ATTENDANCE_REPORT_INTERVAL - 10_000);
		expect(reports).toHaveLength(1);
		expect(reports[0]).toMatchObject({ startedAt: 1_000_000, people: [ { name: 'Kate', userId: '7', joinedAt: 1_000_000 }, { name: 'Tom', joinedAt: 1_010_000 } ] });
		expect(reports[0].endedAt).toBeUndefined();
		expect(reports[0].people[1].userId).toBeUndefined();

		attendance.leave(tom);
		await jest.advanceTimersByTimeAsync(ATTENDANCE_REPORT_INTERVAL);
		expect(reports).toHaveLength(2);
		expect(reports[1].sessionId).toBe(reports[0].sessionId);
		expect(reports[1].people).toEqual([ { ...reports[0].people[1], leftAt: 1_060_000 } ]);
	});

	test('without changes only says every five minutes that the meeting goes on', async () => {
		const { attendance, reports } = setup();

		attendance.join(makePeer('Kate'));
		await jest.advanceTimersByTimeAsync(ATTENDANCE_REPORT_INTERVAL);
		await jest.advanceTimersByTimeAsync(ATTENDANCE_ALIVE_INTERVAL - 1);
		expect(reports).toHaveLength(1);

		await jest.advanceTimersByTimeAsync(1);
		expect(reports).toHaveLength(2);
		expect(reports[1].people).toEqual([]);
	});

	test('reports the end at once when the last one leaves, and nothing after that', async () => {
		const { attendance, reports } = setup();
		const kate = makePeer('Kate');

		attendance.join(kate);
		await jest.advanceTimersByTimeAsync(5_000);
		attendance.leave(kate);
		await jest.advanceTimersByTimeAsync(0);

		expect(attendance.ended).toBe(true);
		expect(reports).toHaveLength(1);
		expect(reports[0]).toMatchObject({ endedAt: 1_005_000, people: [ { name: 'Kate', leftAt: 1_005_000 } ] });

		await jest.advanceTimersByTimeAsync(ATTENDANCE_RETRY_FOR);
		expect(reports).toHaveLength(1);
		expect(timersOfTheList()).toBe(0);
	});

	test('end() gives everyone who is still there their leave time', async () => {
		const { attendance, reports } = setup();

		attendance.join(makePeer('Kate'));
		attendance.join(makePeer('Tom'));
		await jest.advanceTimersByTimeAsync(5_000);
		attendance.end();
		await jest.advanceTimersByTimeAsync(0);

		expect(reports).toHaveLength(1);
		expect(reports[0].people.map(({ leftAt }) => leftAt)).toEqual([ 1_005_000, 1_005_000 ]);
	});

	test('sends a new name, and the account of a guest who signs in, for the same stay', async () => {
		const { attendance, reports } = setup();
		const kate = makePeer('Kate');

		attendance.join(kate);
		await jest.advanceTimersByTimeAsync(ATTENDANCE_REPORT_INTERVAL);
		kate.displayName = 'Kate M';
		kate.setManagedId('7');
		await jest.advanceTimersByTimeAsync(ATTENDANCE_REPORT_INTERVAL);

		expect(reports[1].people).toEqual([ { ...reports[0].people[0], name: 'Kate M', userId: '7' } ]);
	});

	test('keeps the account after a sign-out', async () => {
		const { attendance, reports } = setup();
		const peer = makePeer('Kate', '7');

		attendance.join(peer);
		peer.setManagedId(undefined);
		attendance.leave(peer);
		await jest.advanceTimersByTimeAsync(0);

		expect(reports[0].people).toMatchObject([ { userId: '7' } ]);
	});

	test('keeps what could not be delivered and sends its latest state later, also after the end', async () => {
		let reachable = false;
		const { attendance, reports } = setup(async () => {
			if (!reachable) throw new Error('not reachable');

			return true;
		});
		const kate = makePeer('Kate');
		const tom = makePeer('Tom');

		attendance.join(kate);
		attendance.join(tom);
		await jest.advanceTimersByTimeAsync(ATTENDANCE_REPORT_INTERVAL);
		attendance.leave(tom);
		attendance.leave(kate);
		await jest.advanceTimersByTimeAsync(0);
		expect(reports).toHaveLength(2);

		reachable = true;
		await jest.advanceTimersByTimeAsync(ATTENDANCE_REPORT_INTERVAL);
		expect(reports).toHaveLength(3);
		expect(reports[2].endedAt).toBe(1_060_000);
		expect(names(reports[2]).sort()).toEqual([ 'Kate', 'Tom' ]);
		expect(reports[2].people.every(({ leftAt }) => leftAt === 1_060_000)).toBe(true);
		expect(timersOfTheList()).toBe(0);
	});

	test('gives up an hour after the end', async () => {
		const { attendance, reports } = setup(async () => { throw new Error('not reachable'); });
		const kate = makePeer('Kate');

		attendance.join(kate);
		attendance.leave(kate);
		await jest.advanceTimersByTimeAsync(ATTENDANCE_RETRY_FOR + (2 * ATTENDANCE_REPORT_INTERVAL));

		expect(reports.length).toBeGreaterThan(50);
		expect(timersOfTheList()).toBe(0);
	});

	test('sends one report at a time; a change during it goes into the next one', async () => {
		let release: () => void = () => undefined;
		const { attendance, reports } = setup(() => new Promise((resolve) => { release = () => resolve(true); }));
		const kate = makePeer('Kate');
		const tom = makePeer('Tom');

		attendance.join(kate);
		attendance.join(tom);
		await jest.advanceTimersByTimeAsync(ATTENDANCE_REPORT_INTERVAL);
		attendance.leave(tom);
		await jest.advanceTimersByTimeAsync(2 * ATTENDANCE_REPORT_INTERVAL);
		expect(reports).toHaveLength(1);
		expect(reports[0].people[1].leftAt).toBeUndefined();

		attendance.leave(kate);
		release();
		await jest.advanceTimersByTimeAsync(ATTENDANCE_REPORT_INTERVAL);
		expect(reports).toHaveLength(2);
		expect(names(reports[1])).toEqual([ 'Tom', 'Kate' ]);
		expect(reports[1].endedAt).toBe(1_180_000);
		release();
		await jest.advanceTimersByTimeAsync(0);
	});

	test.each([ [ 'keeps no list', async () => false ], [ 'is closed', () => undefined ] ])('stops when the management server %s', async (_, answer) => {
		const { attendance, reports } = setup(answer);
		const kate = makePeer('Kate');

		attendance.join(kate);
		await jest.advanceTimersByTimeAsync(ATTENDANCE_REPORT_INTERVAL);
		attendance.join(makePeer('Tom'));
		await jest.advanceTimersByTimeAsync(2 * ATTENDANCE_ALIVE_INTERVAL);
		attendance.end();
		await jest.advanceTimersByTimeAsync(0);

		expect(reports).toHaveLength(1);
		expect(timersOfTheList()).toBe(0);
	});
});
