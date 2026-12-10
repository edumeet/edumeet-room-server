import { Logger } from 'edumeet-common';

const logger = new Logger('MlsGroup');

export const FOUNDER_TIMEOUT_MS = 10_000;
export const JOINER_TIMEOUT_MS = 5_000;
export const WAIT_RETRY_MS = 500;
export const WAITER_STALE_MS = 2_000;
export const DEPARTURE_COMMIT_MS = 60_000;
export const UNDO_WINDOW_MS = 30_000;
export const UNDO_BUDGET_BYTES = 32 * 1024 * 1024;

export type JoinInfo =
	| { role: 'founder' }
	| { role: 'joiner'; epoch: number; groupInfo: string }
	| { role: 'wait'; retryAfterMs: number; founding?: true };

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
// disappears, or times out, later peers are told to wait and ask again. Then the peer that has
// waited longest takes over, so that nobody goes ahead with a new connection. Once the group exists,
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
// The header check cannot tell a well-formed commit from one whose body nobody can apply. Every
// commit taken gets a sequence number that goes out with it, and members that cannot apply a
// commit report that number. Once at least two and more than half of the members that were there
// for it have, the commit is undone together with every commit built on it: the epoch and GroupInfo
// go back to what they were before it, so one participant cannot lock everyone out of the group,
// not even with several commits in a row. Every commit of the last UNDO_WINDOW_MS can be undone this way. What they replaced is never
// dropped to make room, or a burst of commits would push the reported one out before the reports
// arrive: past UNDO_BUDGET_BYTES, a new commit is refused instead.
export class MlsGroup {
	#epoch?: number;
	#groupId?: string;
	#groupInfo?: string;
	#founder?: { peerId: string; since: number };
	#joiner?: { peerId: string; since: number };
	// When members left, oldest first; each lets one commit through.
	#departures: number[] = [];
	#keyPackages = new Map<string, string>();
	// Peers whose founding or commit was taken, while they are here, each with the number of the last
	// commit before it: only members that were there for a commit can report it, and only they count.
	readonly #members = new Map<string, number>();
	// What each recent commit replaced, oldest first, to undo it and the commits built on it.
	#history: { seq: number; committer: string; epoch: number; groupInfo: string; departure: boolean; newMember: boolean; at: number }[] = [];
	#historyBytes = 0;
	#seq = 0;
	readonly #rejects = new Map<number, Set<string>>();
	// Until when each committer of an undone commit may not use a departure. The departure goes
	// back for an honest member to remove the leaver with; without the bar the same participant
	// could take it again at once, and offer an unusable commit to everyone in a loop.
	readonly #barred = new Map<string, number>();
	// Founders whose time ran out before they published; while another peer waits, none of them
	// founds again, or two peers could pass the role back and forth and the room would never get one.
	readonly #timedOutFounders = new Set<string>();
	// Peers that asked to found, in the order they first asked, with when they last asked. A peer
	// that stopped asking does not hold the others up.
	readonly #waiting = new Map<string, number>();

	public get exists(): boolean {
		return this.#groupInfo !== undefined;
	}

	public get epoch(): number | undefined {
		return this.#epoch;
	}

	public get founder(): string | undefined {
		return this.#founder?.peerId;
	}

	public get lastCommitSeq(): number {
		return this.#seq;
	}

	#joinerBusy(peerId: string, now: number): boolean {
		return this.#joiner !== undefined && this.#joiner.peerId !== peerId && now - this.#joiner.since < JOINER_TIMEOUT_MS;
	}

	// Past the budget a joiner is told to wait rather than have its commit refused: the client gives
	// up after a number of refusals, but waits as long as it takes the window to move on.
	#full(now: number): boolean {
		this.#prune(now);

		return this.#historyBytes + (this.#groupInfo?.length ?? 0) > UNDO_BUDGET_BYTES;
	}

	// How long the GroupInfo is that join() would answer this peer with now; 0 when it
	// would answer something else. For the caller to limit how often it is handed out.
	public joinAnswerLength(peerId: string, now = Date.now()): number {
		if (this.#epoch === undefined || this.#groupInfo === undefined || this.#joinerBusy(peerId, now) || this.#full(now)) return 0;

		return this.#groupInfo.length;
	}

	public join(peerId: string, now = Date.now()): JoinInfo {
		if (this.#epoch !== undefined && this.#groupInfo !== undefined) {
			if (this.#joinerBusy(peerId, now) || this.#full(now)) return { role: 'wait', retryAfterMs: WAIT_RETRY_MS };

			if (this.#joiner?.peerId !== peerId) this.#joiner = { peerId, since: now };

			return { role: 'joiner', epoch: this.#epoch, groupInfo: this.#groupInfo };
		}

		this.#waiting.set(peerId, now);

		if (this.#founder && this.#founder.peerId !== peerId && now - this.#founder.since < FOUNDER_TIMEOUT_MS)
			return { role: 'wait', retryAfterMs: WAIT_RETRY_MS, founding: true };

		// Asking again does not extend the founder's time, or a founder that never publishes would
		// keep everyone else waiting for as long as it keeps asking.
		if (this.#founder?.peerId !== peerId) {
			if (this.#nextFounder(now) !== peerId) return { role: 'wait', retryAfterMs: WAIT_RETRY_MS, founding: true };

			if (this.#founder) this.#timedOutFounders.add(this.#founder.peerId);

			logger.debug('join() founder chosen [peerId: %s]', peerId);

			this.#founder = { peerId, since: now };
		}

		return { role: 'founder' };
	}

	#nextFounder(now: number): string | undefined {
		let timedOut: string | undefined;

		for (const [ id, asked ] of this.#waiting) {
			if (id === this.#founder?.peerId || now - asked >= WAITER_STALE_MS) continue;
			if (!this.#timedOutFounders.has(id)) return id;

			timedOut ??= id;
		}

		return timedOut;
	}

	// Only a founding: once the group exists, a GroupInfo comes with the commit that made its epoch,
	// where the members can report the commit and have both undone.
	public publish(peerId: string, epoch: number, groupInfo: string, groupId?: string): boolean {
		if (this.exists || this.#founder?.peerId !== peerId || epoch !== 0) return false;

		this.#epoch = epoch;
		this.#groupId = groupId;
		this.#groupInfo = groupInfo;
		this.#founder = undefined;
		this.#timedOutFounders.clear();
		this.#waiting.clear();
		this.#members.set(peerId, this.#seq);

		logger.debug('publish() group founded [peerId: %s, epoch: %s]', peerId, epoch);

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

		if (this.#joiner?.peerId !== peerId && (this.#departures.length === 0 || (this.#barred.get(peerId) ?? 0) > now)) {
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

		this.#prune(now);

		const replaced = this.#groupInfo as string;

		if (this.#historyBytes + replaced.length > UNDO_BUDGET_BYTES) {
			logger.debug('commit() refused, too much to undo already [peerId: %s, epoch: %s]', peerId, epoch);

			return { accepted: false, epoch };
		}

		const joining = this.#joiner?.peerId === peerId;

		this.#history.push({
			seq: ++this.#seq,
			committer: peerId,
			epoch,
			groupInfo: replaced,
			departure: !joining,
			newMember: !this.#members.has(peerId),
			at: now,
		});
		this.#historyBytes += replaced.length;

		this.#epoch = epoch + 1;
		this.#groupInfo = groupInfo;
		if (!this.#members.has(peerId)) this.#members.set(peerId, this.#seq);

		if (joining) this.#joiner = undefined;
		else this.#departures.shift();

		return { accepted: true, epoch: this.#epoch };
	}

	public reject(peerId: string, seq: number, now = Date.now()): RejectResult {
		const current = this.#epoch ?? -1;

		this.#prune(now);

		const index = this.#history.findIndex((entry) => entry.seq === seq);
		const reported = this.#history[index];

		if (!reported || peerId === reported.committer || !((this.#members.get(peerId) ?? seq) < seq)) return { rolledBack: false, epoch: current };

		const reports = this.#rejects.get(seq) ?? new Set<string>();

		reports.add(peerId);
		this.#rejects.set(seq, reports);

		const others = [ ...this.#members ].filter(([ id, since ]) => id !== reported.committer && since < seq).length;

		// At least two, or whoever founds a group could undo, alone, every commit that adds someone to it.
		if (reports.size < 2 || reports.size * 2 <= others) return { rolledBack: false, epoch: current };

		logger.debug('reject() commit undone [committer: %s, seq: %s, epoch: %s, back to: %s]', reported.committer, seq, current, reported.epoch);

		// Newest first. A departure a removal used is given back with a fresh date, so that the
		// removal can be offered again even when the first one came at the end of its time.
		for (const undone of this.#history.splice(index).reverse()) {
			if (undone.departure) this.#departures.push(now);
			if (undone.newMember) this.#members.delete(undone.committer);

			this.#historyBytes -= undone.groupInfo.length;
			this.#rejects.delete(undone.seq);
		}

		this.#epoch = reported.epoch;
		this.#groupInfo = reported.groupInfo;
		this.#barred.set(reported.committer, now + UNDO_WINDOW_MS);

		return { rolledBack: true, epoch: reported.epoch };
	}

	#prune(now: number): void {
		while (this.#history.length > 0 && now - this.#history[0].at >= UNDO_WINDOW_MS) {
			const dropped = this.#history.shift();

			if (dropped) {
				this.#historyBytes -= dropped.groupInfo.length;
				this.#rejects.delete(dropped.seq);
			}
		}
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

		this.#barred.delete(peerId);

		for (const reports of this.#rejects.values()) reports.delete(peerId);

		this.#waiting.delete(peerId);

		if (this.#founder?.peerId === peerId) this.#founder = undefined;
		if (this.#joiner?.peerId === peerId) this.#joiner = undefined;
	}

	public reset(): void {
		this.#epoch = undefined;
		this.#groupId = undefined;
		this.#groupInfo = undefined;
		this.#founder = undefined;
		this.#joiner = undefined;
		this.#departures = [];
		this.#keyPackages.clear();
		this.#members.clear();
		this.#history = [];
		this.#historyBytes = 0;
		this.#rejects.clear();
		this.#barred.clear();
		this.#timedOutFounders.clear();
		this.#waiting.clear();
	}
}
