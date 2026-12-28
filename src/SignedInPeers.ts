import { Logger } from 'edumeet-common';
import { Permission } from './common/authorization';
import type { Peer } from './Peer';
import type Room from './Room';

const logger = new Logger('SignedInPeers');

export const SIGNED_IN_DELAY = 500;

export interface Account {
	name: string;
	admin: boolean;
}

// eslint-disable-next-line no-unused-vars
export type LoadAccounts = (userIds: string[]) => Promise<Map<string, Account>> | undefined;

export const asAccounts = (found: unknown): Map<string, Account> => {
	const rows = Array.isArray(found) ? found : (found as { data?: unknown[] } | undefined)?.data ?? [];

	return new Map((rows as Record<string, unknown>[]).map(({ id, name, roles, tenantAdmin, tenantOwner }) => [ String(id), {
		name: typeof name === 'string' ? name.trim() : '',
		admin: String(roles ?? '').includes('super-admin') || Boolean(tenantAdmin) || Boolean(tenantOwner),
	} ]));
};

export default class SignedInPeers {
	readonly #room: Room;
	readonly #accounts = new Map<string, Account | undefined>();
	readonly #told = new Map<Peer, Map<string, string>>();
	#loading = false;
	#timer?: ReturnType<typeof setTimeout>;

	constructor(room: Room) {
		this.#room = room;
	}

	public changed(): void {
		if (this.#timer || this.#room.closed) return;

		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.tell();
		}, SIGNED_IN_DELAY);
		this.#timer.unref();
	}

	public reconnected(viewer: Peer): void {
		this.#told.delete(viewer);
		this.changed();
	}

	public close(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#told.clear();
	}

	private tell(): void {
		const inRoom = new Set(this.#room.peers.items);
		const signedIn = [ ...inRoom, ...this.#room.lobbyPeers.items ].filter((p) => p.managedId && !p.headless);
		const viewers = new Set([ ...inRoom ].filter((p) => !p.headless && p.hasPermission(Permission.PROMOTE_PEER)));

		const owners = [ ...viewers ].filter((p) => this.isOwner(p));

		if (owners.length > 0) this.load(owners.some((p) => this.seesNames(p)) ? signedIn : owners);

		const nobody = new Map<string, string>();
		const withoutNames = new Map(signedIn.map((p) => [ p.id, '' ]));
		const withNames = new Map(signedIn.map((p) => [ p.id, this.accountOf(p)?.name ?? '' ]));

		for (const peer of new Set([ ...this.#told.keys(), ...viewers ])) {
			if (!inRoom.has(peer)) this.#told.delete(peer);
			else if (!viewers.has(peer)) this.tellPeer(peer, nobody);
			else this.tellPeer(peer, this.seesNames(peer) ? withNames : withoutNames);
		}
	}

	private tellPeer(peer: Peer, signedIn: Map<string, string>): void {
		const told = this.#told.get(peer) ?? new Map<string, string>();
		const peers = [ ...signedIn ]
			.filter(([ peerId, name ]) => told.get(peerId) !== name)
			.map(([ peerId, name ]) => ({ peerId, accountName: name || undefined }));
		const removed = [ ...told.keys() ].filter((peerId) => !signedIn.has(peerId));

		if (peers.length === 0 && removed.length === 0) return;

		this.#told.set(peer, signedIn);
		peer.notifyOnce({ method: 'signedInPeers', data: { peers, removed } });
	}

	private accountOf(peer: Peer): Account | undefined {
		return peer.managedId ? this.#accounts.get(peer.managedId) : undefined;
	}

	private isOwner(peer: Peer): boolean {
		return Boolean(peer.managedId) && this.#room.owners.some((o) => o.userId === peer.managedId);
	}

	private seesNames(peer: Peer): boolean {
		if (!this.isOwner(peer)) return false;

		return this.#room.showsUserDetails || Boolean(this.#room.attendanceDays) || Boolean(this.accountOf(peer)?.admin);
	}

	private async load(signedIn: Peer[]): Promise<void> {
		const missing = [ ...new Set(signedIn.map((p) => p.managedId as string)) ].filter((userId) => !this.#accounts.has(userId));

		if (this.#loading || !this.#room.loadAccounts || missing.length === 0) return;

		this.#loading = true;

		try {
			const found = await this.#room.loadAccounts(missing);

			missing.forEach((userId) => this.#accounts.set(userId, found?.get(userId)));
			this.changed();
		} catch (err) {
			logger.warn({ err }, 'load() account names not read [roomId: %s]', this.#room.id);
		} finally {
			this.#loading = false;
		}
	}
}
