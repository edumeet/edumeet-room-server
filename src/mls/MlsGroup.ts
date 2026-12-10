import { Logger } from 'edumeet-common';

const logger = new Logger('MlsGroup');

export const FOUNDER_TIMEOUT_MS = 10_000;
export const JOINER_TIMEOUT_MS = 5_000;
export const WAIT_RETRY_MS = 500;
export const DEPARTURE_COMMIT_MS = 60_000;

export type JoinInfo =
	| { role: 'founder' }
	| { role: 'joiner'; epoch: number; groupInfo: string }
	| { role: 'wait'; retryAfterMs: number };

export type CommitResult = { accepted: boolean; epoch: number };
export type RejectResult = { rolledBack: boolean; epoch: number };

// The room server's share of an MLS group: it orders commits and hands newcomers the current
// GroupInfo. It never holds a secret. What it stores is base64 handed to it by the members, of
// which the caller reads only the public header (mlsHeader.ts) to pass on the group id, so that a
// message of another group, or one that is no MLS message at all, never replaces the group's
// state. Its main rule is the epoch check, which is what makes two members committing at once
// safe: the first commit built on the current epoch wins, the rest are refused and their senders
// catch up from the winner.
//
// The first peer to ask is told to found the group; until it publishes the initial GroupInfo, or
// disappears, or times out, later peers are told to wait and ask again. Once the group exists,
// joiners are admitted one at a time for the same reason: every external commit is built on the
// current GroupInfo, so two joiners handed the same one would race and all but one would have to
// start over, which in a room where two hundred people arrive together is quadratic work and a
// good chance of giving up. A joiner holds its turn until its commit is accepted, it leaves, or
// it times out.
//
// A commit also needs a reason: it adds the joiner whose turn it is, or removes members who left.
// Those are the only commits the client makes, and without the rule any member could offer
// commits in a loop, each passed on to everyone. Each member that leaves lets one commit through
// within DEPARTURE_COMMIT_MS: one commit may remove several, and members who leave while a
// removal is on its way need a commit of their own.
//
// The header check cannot tell a well-formed commit from one whose body nobody can apply. Members
// that cannot apply the commit that made the current epoch say so, and once more than half of the
// other members have, the commit is undone: the epoch and GroupInfo go back to what they were
// before it, so one participant cannot lock everyone out of the group. Only the latest commit can
// be undone, and only once.
export class MlsGroup {
	#epoch?: number;
	#groupId?: string;
	#groupInfo?: string;
	#founder?: { peerId: string; since: number };
	#joiner?: { peerId: string; since: number };
	#committer?: string;
	// When members left, oldest first; each lets one commit through.
	#departures: number[] = [];
	#keyPackages = new Map<string, string>();
	// Peers whose founding or commit was taken, while they are here.
	readonly #members = new Set<string>();
	#previous?: { epoch: number; groupInfo: string; committer?: string; departure?: number; newMember: boolean };
	readonly #rejects = new Set<string>();
	// Founders whose time ran out before they published; none of them founds again until a group
	// exists, or two peers could pass the role back and forth and the room would never get one.
	readonly #timedOutFounders = new Set<string>();

	public get exists(): boolean {
		return this.#groupInfo !== undefined;
	}

	public get epoch(): number | undefined {
		return this.#epoch;
	}

	public get founder(): string | undefined {
		return this.#founder?.peerId;
	}

	#joinerBusy(peerId: string, now: number): boolean {
		return this.#joiner !== undefined && this.#joiner.peerId !== peerId && now - this.#joiner.since < JOINER_TIMEOUT_MS;
	}

	// How long the GroupInfo is that join() would answer this peer with now; 0 when it
	// would answer something else. For the caller to limit how often it is handed out.
	public joinAnswerLength(peerId: string, now = Date.now()): number {
		if (this.#epoch === undefined || this.#groupInfo === undefined || this.#joinerBusy(peerId, now)) return 0;

		return this.#groupInfo.length;
	}

	public join(peerId: string, now = Date.now()): JoinInfo {
		if (this.#epoch !== undefined && this.#groupInfo !== undefined) {
			if (this.#joinerBusy(peerId, now)) return { role: 'wait', retryAfterMs: WAIT_RETRY_MS };

			if (this.#joiner?.peerId !== peerId) this.#joiner = { peerId, since: now };

			return { role: 'joiner', epoch: this.#epoch, groupInfo: this.#groupInfo };
		}

		if (this.#founder && this.#founder.peerId !== peerId && now - this.#founder.since < FOUNDER_TIMEOUT_MS)
			return { role: 'wait', retryAfterMs: WAIT_RETRY_MS };

		if (this.#timedOutFounders.has(peerId)) return { role: 'wait', retryAfterMs: WAIT_RETRY_MS };

		// Asking again does not extend the founder's time, or a founder that never publishes would
		// keep everyone else waiting for as long as it keeps asking.
		if (this.#founder?.peerId !== peerId) {
			if (this.#founder) this.#timedOutFounders.add(this.#founder.peerId);

			logger.debug('join() founder chosen [peerId: %s]', peerId);

			this.#founder = { peerId, since: now };
		}

		return { role: 'founder' };
	}

	public publish(peerId: string, epoch: number, groupInfo: string, groupId?: string): boolean {
		if (!this.exists) {
			if (this.#founder?.peerId !== peerId || epoch !== 0) return false;

			this.#epoch = epoch;
			this.#groupId = groupId;
			this.#groupInfo = groupInfo;
			this.#founder = undefined;
			this.#timedOutFounders.clear();
			this.#committer = peerId;
			this.#members.add(peerId);

			logger.debug('publish() group founded [peerId: %s, epoch: %s]', peerId, epoch);

			return true;
		}

		// A GroupInfo describes the epoch its committer produced; nobody else gets to restate it.
		if (epoch !== this.#epoch || peerId !== this.#committer || groupId !== this.#groupId) return false;

		this.#groupInfo = groupInfo;

		return true;
	}

	// The checks that cost nothing: the group, the epoch and a reason for the commit. The caller
	// reads the messages only of a commit that passes them.
	public commitRefusal(peerId: string, epoch: number, now = Date.now()): CommitResult | undefined {
		if (!this.exists || this.#epoch === undefined) return { accepted: false, epoch: -1 };

		if (epoch !== this.#epoch) {
			logger.debug('commit() refused, stale epoch [peerId: %s, epoch: %s, current: %s]', peerId, epoch, this.#epoch);

			return { accepted: false, epoch: this.#epoch };
		}

		while (this.#departures.length > 0 && now - this.#departures[0] >= DEPARTURE_COMMIT_MS) this.#departures.shift();

		if (this.#joiner?.peerId !== peerId && this.#departures.length === 0) {
			logger.debug('commit() refused, no turn to join and nobody left [peerId: %s, epoch: %s]', peerId, epoch);

			return { accepted: false, epoch: this.#epoch };
		}

		return undefined;
	}

	public commit(peerId: string, epoch: number, groupInfo: string, now = Date.now(), groupId?: string): CommitResult {
		const refusal = this.commitRefusal(peerId, epoch, now);

		if (refusal) return refusal;

		if (groupId !== this.#groupId) {
			logger.debug('commit() refused, another group [peerId: %s, epoch: %s]', peerId, epoch);

			return { accepted: false, epoch };
		}

		const joining = this.#joiner?.peerId === peerId;

		this.#previous = {
			epoch,
			groupInfo: this.#groupInfo as string,
			committer: this.#committer,
			departure: joining ? undefined : this.#departures[0],
			newMember: !this.#members.has(peerId),
		};
		this.#rejects.clear();

		this.#epoch = epoch + 1;
		this.#groupInfo = groupInfo;
		this.#committer = peerId;
		this.#members.add(peerId);

		if (joining) this.#joiner = undefined;
		else this.#departures.shift();

		return { accepted: true, epoch: this.#epoch };
	}

	public reject(peerId: string, epoch: number): RejectResult {
		const current = this.#epoch ?? -1;
		const previous = this.#previous;
		const committer = this.#committer;

		if (!previous || epoch !== current || peerId === committer || !this.#members.has(peerId)) return { rolledBack: false, epoch: current };

		this.#rejects.add(peerId);

		const others = [ ...this.#members ].filter((id) => id !== committer).length;

		if (this.#rejects.size * 2 <= others) return { rolledBack: false, epoch: current };

		logger.debug('reject() commit undone [committer: %s, epoch: %s, back to: %s]', committer, current, previous.epoch);

		this.#epoch = previous.epoch;
		this.#groupInfo = previous.groupInfo;
		this.#committer = previous.committer;

		if (previous.departure !== undefined) this.#departures.unshift(previous.departure);
		if (previous.newMember && committer) this.#members.delete(committer);

		this.#previous = undefined;
		this.#rejects.clear();

		return { rolledBack: true, epoch: previous.epoch };
	}

	public storeKeyPackage(peerId: string, keyPackage: string): void {
		this.#keyPackages.set(peerId, keyPackage);
	}

	public keyPackages(): Record<string, string> {
		return Object.fromEntries(this.#keyPackages);
	}

	public removePeer(peerId: string, now = Date.now()): void {
		this.#keyPackages.delete(peerId);
		this.#departures.push(now);
		this.#members.delete(peerId);
		this.#rejects.delete(peerId);

		if (this.#founder?.peerId === peerId) this.#founder = undefined;
		if (this.#joiner?.peerId === peerId) this.#joiner = undefined;
	}

	public reset(): void {
		this.#epoch = undefined;
		this.#groupId = undefined;
		this.#groupInfo = undefined;
		this.#founder = undefined;
		this.#joiner = undefined;
		this.#committer = undefined;
		this.#departures = [];
		this.#keyPackages.clear();
		this.#members.clear();
		this.#previous = undefined;
		this.#rejects.clear();
		this.#timedOutFounders.clear();
	}
}
