import { randomUUID } from 'crypto';
import { Logger } from 'edumeet-common';
import { Peer } from './Peer';

const logger = new Logger('Attendance');

export const ATTENDANCE_REPORT_INTERVAL = 60_000;
export const ATTENDANCE_ALIVE_INTERVAL = 5 * 60_000;
export const ATTENDANCE_RETRY_FOR = 60 * 60_000;

export interface AttendanceStay {
	stayId: string;
	userId?: string;
	name: string;
	joinedAt: number;
	leftAt?: number;
}

export interface AttendanceReport {
	sessionId: string;
	startedAt: number;
	endedAt?: number;
	meetingToken?: string;
	people: AttendanceStay[];
}

// eslint-disable-next-line no-unused-vars
export type SendAttendanceReport = (report: AttendanceReport) => Promise<boolean> | undefined;

interface AttendanceOptions {
	roomId: string;
	meetingToken?: string;
	send: SendAttendanceReport;
}

export default class Attendance {
	readonly #roomId: string;
	readonly #meetingToken?: string;
	readonly #send: SendAttendanceReport;
	readonly #sessionId = randomUUID();
	readonly #startedAt = Date.now();
	#endedAt?: number;
	#present = new Map<Peer, AttendanceStay>();
	#unsent = new Set<AttendanceStay>();
	#lastReportAt = this.#startedAt;
	#reporting = false;
	#timer?: ReturnType<typeof setInterval>;

	constructor({ roomId, meetingToken, send }: AttendanceOptions) {
		this.#roomId = roomId;
		this.#meetingToken = meetingToken;
		this.#send = send;
		this.#timer = setInterval(() => this.onInterval(), ATTENDANCE_REPORT_INTERVAL);
		this.#timer.unref();
	}

	public get ended(): boolean {
		return this.#endedAt !== undefined;
	}

	public join(peer: Peer): void {
		const stay = { stayId: randomUUID(), userId: peer.managedId, name: peer.displayName, joinedAt: Date.now() };

		this.#present.set(peer, stay);
		this.#unsent.add(stay);
	}

	public leave(peer: Peer): void {
		const stay = this.#present.get(peer);

		if (!stay) return;

		this.refresh(peer, stay);
		stay.leftAt = Date.now();
		this.#present.delete(peer);
		this.#unsent.add(stay);

		if (this.#present.size > 0) return;

		this.#endedAt = stay.leftAt;
		this.report();
	}

	public end(): void {
		[ ...this.#present.keys() ].forEach((peer) => this.leave(peer));
	}

	private refresh(peer: Peer, stay: AttendanceStay): void {
		const userId = peer.managedId ?? stay.userId;

		if (stay.name === peer.displayName && stay.userId === userId) return;

		stay.name = peer.displayName;
		stay.userId = userId;
		this.#unsent.add(stay);
	}

	private onInterval(): void {
		if (this.#endedAt !== undefined && Date.now() - this.#endedAt > ATTENDANCE_RETRY_FOR) {
			logger.error('onInterval() the last report could not be delivered [roomId: %s]', this.#roomId);

			return this.stop();
		}

		this.#present.forEach((stay, peer) => this.refresh(peer, stay));

		if (this.ended || this.#unsent.size > 0 || Date.now() - this.#lastReportAt >= ATTENDANCE_ALIVE_INTERVAL) this.report();
	}

	private async report(): Promise<void> {
		if (this.#reporting || !this.#timer) return;

		this.#reporting = true;

		const stays = [ ...this.#unsent ];
		const endedAt = this.#endedAt;

		this.#unsent.clear();

		try {
			const kept = await this.#send({
				sessionId: this.#sessionId,
				startedAt: this.#startedAt,
				endedAt,
				meetingToken: this.#meetingToken,
				people: stays.map((stay) => ({ ...stay }))
			});

			this.#lastReportAt = Date.now();
			if (!kept || endedAt !== undefined) this.stop();
		} catch (err) {
			logger.warn({ err }, 'report() failed, trying again later [roomId: %s]', this.#roomId);
			stays.forEach((stay) => this.#unsent.add(stay));
		} finally {
			this.#reporting = false;
		}
	}

	private stop(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
		this.#unsent.clear();
	}
}
